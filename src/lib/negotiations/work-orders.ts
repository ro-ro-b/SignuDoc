import {
  receiptCheck,
  receiptReadContext,
  reviewReceipt,
} from "../dual-tenant/submitted-receipt.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { newPublicReceiptName } from "../dual-workspace/public-receipt-name.ts";
import {
  authorizeMainnetOperation,
  mainnetOperationDigest,
  type MainnetFeeScope,
} from "../dual-tenant/mainnet-authority.ts";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import {
  proveSender,
  type SenderPresence,
  type ViewerPresence,
} from "../dual-tenant/authority.ts";
import { WorkspaceAccess } from "../dual-workspace/console.ts";
import {
  readApprovalRoster,
  proveApprover,
  requireRosterApprover,
  type ApproverPresence,
} from "../dual-tenant/approvers.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import {
  createTenantDraft,
  readTenantEnvelope,
  validateV2Guests,
} from "../dual-tenant/draft.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  hashValue,
  hashBytes,
  proveWorkOrderVersion,
  reconcileWorkOrder,
  publishWorkOrderVersion,
  unproved,
  type NativeVersion,
  type Receipt,
  type Snapshot,
} from "./native.ts";
import { renderWorkOrder } from "./pdf.ts";
import type { Clause } from "./terms.ts";

type WorkOrder = {
  id: string;
  workspace_id: string;
  organization_id: string;
  owner_address: string;
  wallet_id: string;
  member_id: string;
  member_label: string;
  title: string;
  guest_name: string;
  guest_email: string;
  salt: string;
  reused_from: string | null;
  draft_id: string | null;
};
type Version = NativeVersion & {
  request_id: string;
  terms_hash: string;
  pdf_hash: string;
  pdf: Buffer;
  clauses: Clause[];
};
type MemberOrOwner = SenderPresence | ApproverPresence;
export type VersionView = {
  revision: number;
  kind: NativeVersion["kind"];
  clauses: Clause[];
  digest: string;
  pdfHash: string;
  receipt: Receipt | null;
  verified: boolean;
  submitted: boolean;
};
export type WorkOrderView = {
  id: string;
  title: string;
  guest: { name: string; email: string };
  counterpart: string;
  reusedFrom: string | null;
  draftId: string | null;
  versions: VersionView[];
  counterpartReview?: CounterpartReviewView | null;
};
export type OrderSummary = {
  id: string;
  title: string;
  kind: NativeVersion["kind"];
  revision: number;
  confirmed: boolean;
  submitted: boolean;
  draftId: string | null;
};
const id = z.string().uuid();
const paragraph = z
  .string()
  .trim()
  .min(1)
  .max(1600)
  .refine((s) => !/[\x00-\x09\x0b-\x1f\x7f]/u.test(s), "Use readable text");
const heading = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((s) => !/[\x00-\x1f\x7f]/u.test(s), "Use a single line");
const clauses = z
  .array(z.object({ title: heading, text: paragraph }).strict())
  .min(1)
  .max(8);
const opening = z
  .object({
    action: z.literal("open"),
    id,
    title: heading,
    counterpart: z.string().min(1).max(128),
    guest: z.object({ name: heading, email: z.email() }),
    clauses,
    reuseFrom: id.nullable().optional(),
  })
  .strict();
const reviewed = {
  requestId: id,
  revision: z.number().int().min(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
};
const proposal = z
  .object({ action: z.literal("propose"), ...reviewed, clauses })
  .strict();
const acceptance = z
  .object({ action: z.literal("accept"), ...reviewed })
  .strict();
const generate = z
  .object({
    action: z.literal("generate"),
    revision: reviewed.revision,
    digest: reviewed.digest,
  })
  .strict();
const resume = z
  .object({
    action: z.literal("resume"),
    revision: reviewed.revision,
    digest: reviewed.digest,
  })
  .strict();
export type CounterpartReviewView = {
  requestId: string;
  revision: number;
  digest: string;
  clauses: Clause[];
  member: {
    label: string;
    memberId: string;
    walletId: string;
    address: string;
  };
  termsDigest: string;
  reviewDigest: string;
  approved: boolean;
  summary: string;
};
type CounterpartReview = {
  order_id: string;
  request_id: string;
  base_revision: number;
  base_digest: string;
  actor: string;
  clauses: Clause[];
  superseded: boolean;
};
const counterpartOperation = "negotiation:counterpart-proposal";
const counterpartSummary =
  "Authorize the named counterpart to record only this proposed revision on Dual Mainnet: at most one template creation and one mint of one version object. Network fees are unquoted; this is an operation-count limit, not a monetary fee cap. No signature, acceptance or later revision is authorized.";
function counterpartScope(
  p: Pick<SenderPresence, "workspace">,
  o: WorkOrder,
): MainnetFeeScope {
  return {
    workspaceId: o.workspace_id,
    organizationId: o.organization_id,
    ownerAddress: o.owner_address,
    walletId: p.workspace.walletId,
  };
}
function counterpartIntent(o: WorkOrder, row: CounterpartReview) {
  return {
    orderId: o.id,
    requestId: row.request_id,
    baseRevision: row.base_revision,
    baseDigest: row.base_digest,
    revision: row.base_revision + 1,
    memberId: o.member_id,
    memberWalletId: o.wallet_id,
    memberAddress: row.actor,
    termsDigest: termsHash(o, row.base_revision + 1, row.clauses),
    operations: { templateCreations: 1, mints: 1, mintedObjects: 1 },
    feeAmount: "unquoted",
  };
}
async function pendingCounterpart(
  db: DbExecutor,
  order: string,
  request?: string,
) {
  return queryOne<CounterpartReview>(
    db,
    `select * from dual_work_order_counterpart_reviews where order_id=$1 and not superseded${request ? " and request_id=$2" : ""}`,
    request ? [order, request] : [order],
  );
}
async function counterpartView(
  c: TenantContext,
  p: Pick<SenderPresence, "workspace">,
  o: WorkOrder,
  last?: Version,
): Promise<CounterpartReviewView | null> {
  if (workspaceNetwork(c.transport.bases) !== "mainnet") return null;
  const row = await pendingCounterpart(c.database, o.id);
  if (
    !row ||
    row.base_revision !== last?.revision ||
    row.base_digest !== last.terms_hash
  )
    return null;
  const scope = counterpartScope(p, o),
    intent = counterpartIntent(o, row),
    digest = mainnetOperationDigest(scope, counterpartOperation, intent);
  const approved = await queryOne(
    c.database,
    `select 1 from signudoc_mainnet_operation_fee_reviews where workspace_id=$1 and organization_id=$2
      and operation=$3 and review_sha256=$4 and owner_address=$5 and wallet_id=$6`,
    [
      scope.workspaceId,
      scope.organizationId,
      counterpartOperation,
      digest,
      scope.ownerAddress.toLowerCase(),
      scope.walletId,
    ],
  );
  return {
    requestId: row.request_id,
    revision: row.base_revision,
    digest: row.base_digest,
    clauses: row.clauses,
    member: {
      label: o.member_label,
      memberId: o.member_id,
      walletId: o.wallet_id,
      address: row.actor,
    },
    termsDigest: intent.termsDigest,
    reviewDigest: digest,
    approved: Boolean(approved),
    summary: counterpartSummary,
  };
}
/** Called only under the work-order lock, including on native journal resume. */
async function counterpartContext(
  c: TenantContext,
  db: DbExecutor,
  p: MemberOrOwner,
  o: WorkOrder,
  all: Version[],
  v: Version,
) {
  if (
    workspaceNetwork(c.transport.bases) !== "mainnet" ||
    v.kind !== "proposal"
  )
    return c;
  const row = await pendingCounterpart(db, o.id, v.request_id),
    parent = all[v.revision - 2];
  if (
    !row ||
    row.actor !== v.actor ||
    row.base_revision !== parent?.revision ||
    row.base_digest !== parent.terms_hash ||
    all.at(-1)?.revision !== v.revision ||
    hashValue(row.clauses) !== hashValue(v.clauses)
  )
    throw conflict(
      "This counterpart proposal is stale or differs from the owner's exact fee review.",
    );
  return authorizeMainnetOperation(
    c,
    counterpartScope(p, o),
    counterpartOperation,
    counterpartIntent(o, row),
  );
}
/** Stage private terms only. This never creates a version or dispatches a Dual mutation. */
export async function stageCounterpartProposal(
  c: TenantContext,
  p: ApproverPresence,
  order: string,
  body: unknown,
) {
  const input = parse(proposal, body);
  if (workspaceNetwork(c.transport.bases) !== "mainnet")
    throw conflict("Owner fee staging applies only to Mainnet proposals.");
  return lock(c, order, async (db) => {
    const o = await orderFor(db, p.workspace.id, order),
      all = await versions(db, order),
      last = all.at(-1);
    const actor = await actorFor(c, p, o, "proposal");
    if (
      !last ||
      last.revision !== input.revision ||
      last.terms_hash !== input.digest ||
      last.kind === "acceptance"
    )
      throw conflict(
        "Refresh the latest proposal before requesting its fee review.",
      );
    await verifyChain(c, db, o, all);
    if (hashValue(input.clauses) === hashValue(last.clauses))
      throw conflict("Change a clause before proposing a version.");
    const old = await queryOne<CounterpartReview>(
      db,
      "select * from dual_work_order_counterpart_reviews where order_id=$1 and request_id=$2",
      [order, input.requestId],
    );
    if (old) {
      if (
        old.superseded ||
        old.actor !== actor ||
        old.base_revision !== input.revision ||
        old.base_digest !== input.digest ||
        hashValue(old.clauses) !== hashValue(input.clauses)
      )
        throw conflict(
          "This request already identifies another exact proposal. Start a new proposal.",
        );
      return;
    }
    await db.query("begin");
    try {
      await db.query(
        "update dual_work_order_counterpart_reviews set superseded=true where order_id=$1 and not superseded",
        [order],
      );
      await db.query(
        `insert into dual_work_order_counterpart_reviews(order_id,request_id,base_revision,base_digest,actor,clauses,created_at)
        values($1,$2,$3,$4,$5,$6,$7)`,
        [
          order,
          input.requestId,
          input.revision,
          input.digest,
          actor,
          JSON.stringify(input.clauses),
          c.now(),
        ],
      );
      await db.query("commit");
    } catch (error) {
      await db.query("rollback");
      throw error;
    }
  });
}
/** Owner consent is local; publication still requires the member's fresh authority. */
export async function approveCounterpartProposal(
  c: TenantContext,
  p: SenderPresence,
  order: string,
  body: unknown,
) {
  const input = parse(
    z.object({ requestId: id, mainnetReviewSha256: reviewed.digest }).strict(),
    body,
  );
  if (workspaceNetwork(c.transport.bases) !== "mainnet")
    throw conflict("Owner fee staging applies only to Mainnet proposals.");
  return lock(c, order, async (db) => {
    const o = await orderFor(db, p.workspace.id, order),
      all = await versions(db, order),
      last = all.at(-1),
      row = await pendingCounterpart(db, order, input.requestId);
    await owner(c, p, o);
    await requireRosterApprover(c, p, o.wallet_id, o.member_id);
    if (
      !row ||
      row.base_revision !== last?.revision ||
      row.base_digest !== last.terms_hash ||
      last.kind === "acceptance"
    )
      throw conflict(
        "The counterpart proposal changed. Review the current proposal again.",
      );
    await verifyChain(c, db, o, all);
    await authorizeMainnetOperation(
      c,
      counterpartScope(p, o),
      counterpartOperation,
      counterpartIntent(o, row),
      { presence: p, digest: input.mainnetReviewSha256 },
    );
  });
}
const denied = () =>
  new TenantError(
    "forbidden",
    "This work order belongs to its owner and named counterpart.",
    403,
  );
const missing = () => new TenantError("not_found", "No such work order.", 404);
const conflict = (text: string) => new TenantError("conflict", text, 409);
function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const v = schema.safeParse(value);
  if (!v.success)
    throw new TenantError(
      "invalid_request",
      "The work-order request is incomplete or contains invalid text.",
      400,
    );
  return v.data;
}
export const parseWorkOrderOpening = (body: unknown) => parse(opening, body);
const change = z.discriminatedUnion("action", [proposal, acceptance, resume, generate]);
export const parseWorkOrderChange = (body: unknown) => parse(change, body);

const versions = (db: DbExecutor, order: string) =>
  queryMany<Version>(
    db,
    "select * from dual_work_order_versions where order_id=$1 order by revision",
    [order],
  );
async function orderFor(db: DbExecutor, workspace: string, order: string) {
  if (!id.safeParse(order).success) throw missing();
  const row = await queryOne<WorkOrder>(
    db,
    "select * from dual_work_order_negotiations where workspace_id=$1 and id=$2",
    [workspace, order],
  );
  if (!row) throw missing();
  return row;
}
async function currentMember(c: TenantContext, p: ViewerPresence) {
  if (p.role !== "member") return null;
  const access = await WorkspaceAccess.open(
    c.workspace,
    p.session,
    p.workspace,
  );
  const member = (await readApprovalRoster(c, { ...p, access })).find(
    (m) => m.walletId === p.session.row.walletId,
  );
  if (!member) throw denied();
  return member;
}
async function viewerCanSee(c: TenantContext, o: WorkOrder, p: ViewerPresence) {
  if (
    p.workspace.id !== o.workspace_id ||
    p.workspace.organizationId !== o.organization_id ||
    (p.role === "member" &&
      (p.session.row.walletId !== o.wallet_id ||
        (await currentMember(c, p))?.memberId !== o.member_id))
  )
    throw missing();
}
const memberSession = (p: MemberOrOwner): p is ApproverPresence =>
  "role" in p && p.role === "member";
async function owner(c: TenantContext, p: MemberOrOwner, o?: WorkOrder) {
  if (memberSession(p)) throw denied();
  const proof = await proveSender(c, p);
  if (
    o &&
    (proof.organizationId !== o.organization_id ||
      proof.address !== o.owner_address ||
      o.workspace_id !== p.workspace.id)
  )
    throw denied();
  return proof;
}
async function actorFor(
  c: TenantContext,
  p: MemberOrOwner,
  o: WorkOrder,
  kind: NativeVersion["kind"],
) {
  if (kind !== "proposal") return (await owner(c, p, o)).address;
  if (!memberSession(p)) throw denied();
  return (
    await proveApprover(c, p, {
      issuerAddress: o.owner_address,
      memberId: o.member_id,
      walletId: o.wallet_id,
    })
  ).address;
}
async function lock<T>(
  c: TenantContext,
  order: string,
  run: (db: DbExecutor) => Promise<T>,
) {
  const client = await c.database.connect(),
    key = "signudoc:work-order:" + order;
  let held = false,
    discard = false;
  try {
    held =
      (
        await queryOne<{ ok: boolean }>(
          client,
          "select pg_try_advisory_lock(hashtextextended($1,0)) as ok",
          [key],
        )
      )?.ok === true;
    if (!held)
      throw conflict(
        "Another version change is in progress. Refresh the work order.",
      );
    return await run(client);
  } finally {
    try {
      if (held)
        await client.query(
          "select pg_advisory_unlock(hashtextextended($1,0))",
          [key],
        );
    } catch {
      discard = true;
    }
    client.release(discard);
  }
}
function termsHash(o: WorkOrder, revision: number, value: Clause[]) {
  return hashValue({
    schema: "signudoc-private-work-order-v1",
    salt: o.salt,
    case_id: o.id,
    revision,
    title: o.title,
    signing_guest: { name: o.guest_name, email: o.guest_email },
    clauses: value,
  });
}
function snapshot(
  o: WorkOrder,
  v: Pick<Version, "kind" | "revision" | "terms_hash" | "pdf_hash">,
  prev: Receipt | null,
  reuse: Receipt | null,
): Snapshot {
  return {
    schema: "signudoc-work-order-v1",
    case_id: o.id,
    organization_id: o.organization_id,
    workspace_sha256: hashValue(o.workspace_id),
    counterpart_sha256: hashValue([o.salt, o.wallet_id, o.member_id]),
    revision: v.revision,
    event: v.kind,
    terms_sha256: v.terms_hash,
    pdf_sha256: v.pdf_hash,
    previous_object: prev?.objectId ?? "",
    previous_action: prev?.actionId ?? "",
    previous_hash: prev?.stateHash ?? "",
    reused_object: reuse?.objectId ?? "",
    reused_action: reuse?.actionId ?? "",
  };
}
async function reusedReceipt(db: DbExecutor, o: WorkOrder) {
  if (!o.reused_from) return null;
  const s = await queryOne<{ receipt: Receipt }>(
    db,
    `select v.receipt from dual_work_order_versions v join dual_work_order_negotiations n on n.id=v.order_id
    where v.order_id=$1 and n.workspace_id=$2 and v.kind='acceptance' and v.receipt is not null`,
    [o.reused_from, o.workspace_id],
  );
  if (!s) throw unproved();
  return s.receipt;
}
/** Rebuild the private commitments and re-read every native predecessor from its own immutable object. */
async function verifyChain(
  c: TenantContext,
  db: DbExecutor,
  o: WorkOrder,
  rows: Version[],
  allowPending = false,
  visited = new Set<string>(),
) {
  if (visited.has(o.id)) throw unproved();
  visited.add(o.id);
  const reuse = await reusedReceipt(db, o);
  if (o.reused_from) {
    const parent = await orderFor(db, o.workspace_id, o.reused_from),
      lineage = await versions(db, parent.id),
      accepted = lineage.at(-1);
    if (
      !rows[0] ||
      accepted?.kind !== "acceptance" ||
      !accepted.receipt ||
      hashValue(accepted.clauses) !== hashValue(rows[0].clauses)
    )
      throw unproved();
    await verifyChain(c, db, parent, lineage, false, visited);
  }
  for (const [index, v] of rows.entries()) {
    const prev = rows[index - 1],
      accept = v.kind === "acceptance";
    if (
      v.order_id !== o.id ||
      v.revision !== index + 1 ||
      (index === 0) !== (v.kind === "opening") ||
      prev?.kind === "acceptance" ||
      (v.kind !== "proposal" && v.actor !== o.owner_address) ||
      (v.kind === "proposal" && v.actor === o.owner_address) ||
      (index > 0 && !prev?.receipt) ||
      (accept &&
        (prev?.kind !== "proposal" ||
          v.terms_hash !== prev.terms_hash ||
          v.pdf_hash !== prev.pdf_hash)) ||
      termsHash(o, accept ? v.revision - 1 : v.revision, v.clauses) !==
        v.terms_hash ||
      hashBytes(v.pdf) !== v.pdf_hash ||
      hashValue(
        snapshot(o, v, prev?.receipt ?? null, index === 0 ? reuse : null),
      ) !== hashValue(v.snapshot)
    )
      throw unproved();
    if (!v.receipt) {
      if (allowPending && index === rows.length - 1) continue;
      throw unproved();
    }
    await proveWorkOrderVersion(c, v, v.receipt);
  }
}
async function insertVersion(
  db: DbExecutor,
  o: WorkOrder,
  input: {
    kind: Version["kind"];
    revision: number;
    requestId: string;
    actor: string;
    value: Clause[];
    prev: Version | null;
    reuse: Receipt | null;
  },
) {
  const { prev, kind, revision, value } = input,
    accepted = kind === "acceptance";
  const terms_hash = accepted
    ? prev!.terms_hash
    : termsHash(o, revision, value);
  const pdf = accepted
    ? prev!.pdf
    : await renderWorkOrder({
        title: o.title,
        guest: o.guest_name,
        clauses: value,
        revision,
        termsHash: terms_hash,
      });
  const pdf_hash = hashBytes(pdf),
    publicData = snapshot(
      o,
      { kind, revision, terms_hash, pdf_hash },
      prev?.receipt ?? null,
      input.reuse,
    );
  const v = await queryOne<Version>(
    db,
    `insert into dual_work_order_versions(order_id,revision,request_id,kind,clauses,terms_hash,pdf_hash,pdf,actor,snapshot,public_template_name)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
    [
      o.id,
      revision,
      input.requestId,
      kind,
      JSON.stringify(value),
      terms_hash,
      pdf_hash,
      pdf,
      input.actor,
      publicData,
      newPublicReceiptName(),
    ],
  );
  return v!;
}
async function publish(
  c: TenantContext,
  db: DbExecutor,
  p: MemberOrOwner,
  o: WorkOrder,
  all: Version[],
  v: Version,
) {
  c = await counterpartContext(c, db, p, o, all, v);
  const authorize = async () => {
    if ((await actorFor(c, p, o, v.kind)) !== v.actor) throw denied();
    if (v.kind === "opening")
      await requireRosterApprover(c, p, o.wallet_id, o.member_id);
    await verifyChain(c, db, o, all.slice(0, v.revision), true);
  };
  await authorize();
  await publishWorkOrderVersion(c, db, p, v, authorize);
}
export async function openWorkOrder(
  c: TenantContext,
  p: SenderPresence,
  body: unknown,
) {
  const input = parseWorkOrderOpening(body),
    sender = await owner(c, p),
    guest = validateV2Guests([input.guest])[0]!;
  return lock(c, input.id, async (db) => {
    const member = await requireRosterApprover(c, p, input.counterpart);
    let reuse: Receipt | null = null;
    if (input.reuseFrom) {
      const parent = await orderFor(db, p.workspace.id, input.reuseFrom),
        records = await versions(db, parent.id),
        approved = records.at(-1);
      await verifyChain(c, db, parent, records);
      if (
        approved?.kind !== "acceptance" ||
        !approved.receipt ||
        hashValue(approved.clauses) !== hashValue(input.clauses)
      )
        throw conflict(
          "Reuse the exact accepted clause set. Changes can be proposed on the new work order.",
        );
      reuse = approved.receipt;
    }
    let o = await queryOne<WorkOrder>(
      db,
      "select * from dual_work_order_negotiations where id=$1 and workspace_id=$2",
      [input.id, p.workspace.id],
    );
    if (!o) {
      await db.query("begin");
      try {
        o = await queryOne<WorkOrder>(
          db,
          `insert into dual_work_order_negotiations(id,workspace_id,organization_id,owner_address,wallet_id,member_id,member_label,title,guest_name,guest_email,salt,reused_from,created_at)
          values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning *`,
          [
            input.id,
            p.workspace.id,
            sender.organizationId,
            sender.address,
            member.walletId,
            member.memberId,
            member.label,
            input.title,
            guest.name,
            guest.email,
            randomBytes(24).toString("hex"),
            input.reuseFrom ?? null,
            c.now(),
          ],
        );
        await insertVersion(db, o!, {
          kind: "opening",
          revision: 1,
          actor: sender.address,
          requestId: input.id,
          value: input.clauses,
          prev: null,
          reuse,
        });
        await db.query("commit");
      } catch (e) {
        await db.query("rollback");
        throw e;
      }
    }
    const rows = await versions(db, o!.id),
      first = rows[0];
    if (
      !first ||
      o!.wallet_id !== member.walletId ||
      o!.member_id !== member.memberId ||
      o!.title !== input.title ||
      o!.guest_name !== guest.name ||
      o!.guest_email !== guest.email ||
      o!.reused_from !== (input.reuseFrom ?? null) ||
      hashValue(first.clauses) !== hashValue(input.clauses)
    )
      throw conflict(
        "This work-order reference already identifies different terms.",
      );
    await publish(c, db, p, o!, rows, first);
    return o!.id;
  });
}
class DraftLinkLost extends Error {}
/** Acceptance is terminal. The draft transaction claims its one link, so no
 * pooled connection waits for a second connection to create a draft. */
async function generateAccepted(
  c: TenantContext,
  p: MemberOrOwner,
  order: string,
  input: z.infer<typeof generate>,
) {
  const db = c.database,
    o = await orderFor(db, p.workspace.id, order),
    all = await versions(db, order),
    last = all.at(-1);
  if (!last) throw unproved();
  await owner(c, p, o);
  if (
    last.kind !== "acceptance" ||
    last.revision !== input.revision ||
    last.terms_hash !== input.digest
  )
    throw conflict("Generate only the exact accepted version.");
  await verifyChain(c, db, o, all);
  if (!o.draft_id) {
    try {
      const draft = await createTenantDraft(
        c,
        p,
        {
          title: o.title,
          filename: "work-order.pdf",
          recordVersion: 2,
          guests: [{ name: o.guest_name, email: o.guest_email }],
          pdf: last.pdf,
        },
        {
          linkSource: async (tx, envelopeId) => {
            const linked = await tx.query(
              `update dual_work_order_negotiations n set draft_id=$2 where n.id=$1 and n.draft_id is null
              and exists(select 1 from envelopes e where e.id=$2 and e.workspace_id=n.workspace_id and e.status='draft' and e.source_pdf_hash=$3)
              and exists(select 1 from dual_work_order_versions v where v.order_id=n.id and v.kind='acceptance' and v.pdf_hash=$3 and v.receipt->>'actionId'=$4)`,
              [o.id, envelopeId, last.pdf_hash, last.receipt!.actionId],
            );
            if (linked.rowCount !== 1) throw new DraftLinkLost();
          },
        },
      );
      o.draft_id = draft.envelopeId;
    } catch (error) {
      if (!(error instanceof DraftLinkLost)) throw error;
      o.draft_id = (await orderFor(db, p.workspace.id, order)).draft_id;
      if (!o.draft_id) throw unproved();
    }
  }
  const envelope = await readTenantEnvelope(db, p.workspace.id, o.draft_id);
  if (
    !envelope ||
    envelope.sourcePdfHash !== last.pdf_hash ||
    hashBytes((await c.storage().getObject(envelope.sourcePdfKey)).body) !==
      last.pdf_hash
  )
    throw conflict(
      "The generated draft is unavailable or its stored PDF no longer matches the accepted version.",
    );
}
export async function checkWorkOrderReceipt(
  c: TenantContext,
  p: MemberOrOwner,
  order: string,
  body: Record<string, unknown>,
) {
  c = receiptReadContext(c);
  return lock(c, order, async (db) => {
    const o = await orderFor(db, p.workspace.id, order),
      all = await versions(db, order),
      v = all.at(-1);
    if (
      !body.check ||
      !v ||
      !["opening", "proposal", "acceptance"].includes(v.kind) ||
      v.kind !== body.kind ||
      String(v.revision) !== body.reference
    )
      throw reviewReceipt();
    if ((await actorFor(c, p, o, v.kind)) !== v.actor) throw denied();
    if (v.kind === "opening")
      await requireRosterApprover(c, p, o.wallet_id, o.member_id);
    const ticket = receiptCheck(
      c,
      v,
      {
        area: "negotiations",
        id: order,
        kind: v.kind,
        reference: String(v.revision),
      },
      body.check,
    );
    if (v.receipt && v.receipt.actionId !== v.action_id) throw reviewReceipt();
    await verifyChain(c, db, o, all, true);
    if (!v.receipt) await reconcileWorkOrder(c, db, v, ticket);
    if (c.now() >= ticket.until) throw reviewReceipt();
    return { confirmed: true };
  });
}

export async function changeWorkOrder(
  c: TenantContext,
  p: MemberOrOwner,
  order: string,
  body: unknown,
) {
  const input = parseWorkOrderChange(body);
  if (input.action === "generate") return generateAccepted(c, p, order, input);
  return lock(c, order, async (db) => {
    const o = await orderFor(db, p.workspace.id, order),
      all = await versions(db, order),
      last = all.at(-1);
    if (!last) throw unproved();
    if (memberSession(p) && p.session.row.walletId !== o.wallet_id)
      throw denied();
    if (input.action === "resume") {
      if (last.revision !== input.revision || last.terms_hash !== input.digest)
        throw conflict("Refresh to resume the current version.");
      await publish(c, db, p, o, all, last);
      return;
    }
    const kind = input.action === "propose" ? "proposal" : "acceptance";
    const actor = await actorFor(c, p, o, kind),
      old = all.find((v) => v.request_id === input.requestId);
    if (old) {
      const parent = all[old.revision - 2];
      if (
        old.kind !== kind ||
        old.actor !== actor ||
        parent?.revision !== input.revision ||
        parent.terms_hash !== input.digest ||
        (input.action === "propose" &&
          hashValue(old.clauses) !== hashValue(input.clauses))
      )
        throw conflict(
          "This request already identifies another exact version.",
        );
      await publish(c, db, p, o, all, old);
      return;
    }
    if (
      last.revision !== input.revision ||
      last.terms_hash !== input.digest ||
      last.kind === "acceptance" ||
      (kind === "acceptance" && last.kind !== "proposal")
    )
      throw conflict(
        "Refresh the latest proposal before acting on this work order.",
      );
    await verifyChain(c, db, o, all);
    const value = input.action === "propose" ? input.clauses : last.clauses;
    if (
      input.action === "propose" &&
      hashValue(value) === hashValue(last.clauses)
    )
      throw conflict("Change a clause before proposing a version.");
    if (
      kind === "proposal" &&
      workspaceNetwork(c.transport.bases) === "mainnet"
    ) {
      const row = await pendingCounterpart(db, order, input.requestId);
      if (
        !row ||
        row.actor !== actor ||
        row.base_revision !== input.revision ||
        row.base_digest !== input.digest ||
        hashValue(row.clauses) !== hashValue(value)
      )
        throw conflict(
          "Save this exact counterpart proposal for the owner's fee review first.",
        );
      await authorizeMainnetOperation(
        c,
        counterpartScope(p, o),
        counterpartOperation,
        counterpartIntent(o, row),
      );
    }
    const v = await insertVersion(db, o, {
      actor,
      kind,
      revision: last.revision + 1,
      requestId: input.requestId,
      value,
      prev: last,
      reuse: null,
    });
    await publish(c, db, p, o, [...all, v], v);
  });
}
export async function listWorkOrders(c: TenantContext, p: ViewerPresence) {
  const member = await currentMember(c, p);
  const rows = await queryMany<
    NativeVersion & { id: string; title: string; draftId: string | null }
  >(
    c.database,
    `select n.id,n.title,n.draft_id as "draftId",v.order_id,v.kind,v.revision,v.actor,v.snapshot,v.template_claimed,
            v.public_template_name,v.template_id,v.nonce,v.action_id,v.receipt from dual_work_order_negotiations n
     join lateral (select order_id,kind,revision,actor,snapshot,template_claimed,public_template_name,template_id,nonce,action_id,receipt from dual_work_order_versions
       where order_id=n.id order by revision desc limit 1) v on true
     where n.workspace_id=$1 and ($2 or (n.wallet_id=$3 and n.member_id=$4)) order by n.created_at desc,n.id`,
    [
      p.workspace.id,
      p.role === "owner",
      p.session.row.walletId,
      member?.memberId ?? null,
    ],
  );
  const result: OrderSummary[] = [];
  for (const row of rows) {
    let confirmed = false;
    if (
      row.receipt &&
      row.snapshot.organization_id === p.workspace.organizationId &&
      row.snapshot.workspace_sha256 === hashValue(p.workspace.id) &&
      row.snapshot.case_id === row.id &&
      row.snapshot.revision === row.revision &&
      row.snapshot.event === row.kind
    ) {
      try {
        await proveWorkOrderVersion(c, row, row.receipt);
        confirmed = true;
      } catch {
        /* still listed, with native confirmation unavailable */
      }
    }
    result.push({
      id: row.id,
      title: row.title,
      revision: row.revision,
      kind: row.kind,
      confirmed,
      submitted: row.nonce !== null && Boolean(row.action_id),
      draftId: row.draftId,
    });
  }
  return result;
}
export async function workOrderView(
  c: TenantContext,
  p: ViewerPresence,
  order: string,
): Promise<WorkOrderView> {
  const o = await orderFor(c.database, p.workspace.id, order);
  await viewerCanSee(c, o, p);
  const rows = await versions(c.database, o.id);
  await verifyChain(c, c.database, o, rows, true);
  return {
    id: o.id,
    title: o.title,
    counterpart: o.member_label,
    guest: { name: o.guest_name, email: o.guest_email },
    reusedFrom: o.reused_from,
    draftId: o.draft_id,
    ...(workspaceNetwork(c.transport.bases) === "mainnet"
      ? { counterpartReview: await counterpartView(c, p, o, rows.at(-1)) }
      : {}),
    versions: rows.map((v) => ({
      revision: v.revision,
      kind: v.kind,
      clauses: v.clauses,
      digest: v.terms_hash,
      pdfHash: v.pdf_hash,
      receipt: v.receipt,
      verified: Boolean(v.receipt),
      submitted: v.nonce !== null && Boolean(v.action_id),
    })),
  };
}
export async function workOrderPdf(
  c: TenantContext,
  p: ViewerPresence,
  order: string,
  revision: number,
) {
  const o = await orderFor(c.database, p.workspace.id, order);
  await viewerCanSee(c, o, p);
  const all = await versions(c.database, o.id),
    v = all.find((x) => x.revision === revision);
  if (!v) throw missing();
  await verifyChain(c, c.database, o, all.slice(0, revision));
  return v.pdf;
}
