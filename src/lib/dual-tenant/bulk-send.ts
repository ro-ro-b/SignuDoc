import { randomBytes, randomUUID } from "node:crypto";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { newPublicReceiptName } from "../dual-workspace/public-receipt-name.ts";
import {
  authorizeMainnetOperation,
  mainnetOperationDigest,
} from "./mainnet-authority.ts";
import { readMainnetAgreementReview } from "./mainnet-review.ts";
import { readFacts } from "./agreement.ts";
import { openJson, sealJson } from "../dual-workspace/crypto.ts";
import type { DbExecutor } from "../db/connection.ts";
import { envelopeTitleSchema } from "../schemas/common.ts";
import { proveSender, type SenderPresence } from "./authority.ts";
import { conditionalThreshold } from "./conditional-routing.ts";
import type { TenantContext } from "./context.ts";
import { validateGuests, validateV2Guests } from "./draft.ts";
import { TenantError } from "./protocol.ts";
import { recordAgreement, readIssuedNow } from "./record.ts";
import { sendAgreement } from "./send.ts";
import { latestWrite, readTenantAgreement, readTenantWrites } from "./store.ts";
import { createTenantDraftFromTemplate } from "./templates.ts";
import {
  bulkEmptySnapshot,
  bulkHash,
  publishBulkNative,
  proveBulkNative,
  readBulkNativeRow,
  type BulkBatchNative,
  type BulkNativeReceipt,
  type BulkSnapshot,
} from "./bulk-native.ts";

type BatchInput = {
  confirm: unknown;
  idempotencyKey: unknown;
  templateId: unknown;
  expiresInDays: unknown;
  rows: unknown;
};
type BatchPlan = {
  salt: string;
  templateId: string;
  templateSha256: string;
  expiresInDays: number;
  rows: string[];
};
type PrivateRow = {
  title: string;
  guests: Array<{ name: string; email: string }>;
};
const privatePurpose = (
  organizationId: string,
  workspaceId: string,
  position: number,
) => `tenant-bulk-row|${organizationId}|${workspaceId}|${position}`;
function privateRow(
  context: TenantContext,
  batch: Batch,
  row: BatchRow,
): PrivateRow {
  if (!row.private_payload || row.seal_key_id !== context.key.keyId)
    throw issue(
      "Pending row cannot be opened with this tenant key; nothing was allocated.",
    );
  const opened = openJson(
    context.key.key,
    row.private_payload,
    batch.id,
    privatePurpose(batch.organization_id, batch.workspace_id, row.position),
  );
  if (
    !opened ||
    typeof opened !== "object" ||
    bulkHash({ salt: batch.plan.salt, position: row.position, row: opened }) !==
      batch.plan.rows[row.position - 1]
  )
    throw issue(
      "Pending row ciphertext or binding does not match the immutable plan.",
    );
  return opened as PrivateRow;
}
type Batch = BulkBatchNative & { plan: BatchPlan; request_sha256: string };
type BatchRow = {
  batch_id: string;
  position: number;
  state:
    | "planned"
    | "draft_intent"
    | "draft_ready"
    | "record_pending"
    | "issued"
    | "send_intent"
    | "dispatched"
    | "held";
  envelope_id: string | null;
  draft_sha256: string | null;
  issued_receipt: Record<string, unknown> | null;
  dispatch_receipt: Record<string, unknown> | null;
  hold_reason: string | null;
  private_payload: Buffer | null;
  seal_key_id: string;
};
export type BulkSendView = {
  batchId: string;
  nativeReadback: "not_checked" | "verified" | "blocked";
  state:
    | "pending"
    | "ready"
    | "held"
    | "dispatched"
    | "cancel_pending"
    | "cancelled";
  canContinue: boolean;
  reason: string | null;
  rowCount: number;
  native: BulkNativeReceipt | null;
  rows: Array<{
    position: number;
    state: BatchRow["state"];
    envelopeId: string | null;
    businessRef: string | null;
    reason: string | null;
  }>;
};
const issue = (message: string) =>
  new TenantError("invalid_request", message, 400);
async function batchRow(db: DbExecutor, id: string): Promise<Batch> {
  return (await readBulkNativeRow(db, id)) as Batch;
}
async function rows(db: DbExecutor, id: string) {
  return (
    await db.query<BatchRow>(
      "select * from dual_bulk_rows where batch_id=$1 order by position",
      [id],
    )
  ).rows;
}
async function template(db: DbExecutor, workspaceId: string, id: string) {
  const found = await db.query<{ definition: Record<string, unknown> }>(
    "select row_to_json(t) as definition from dual_tenant_agreement_templates t where id=$1 and workspace_id=$2",
    [id, workspaceId],
  );
  const definition = found.rows[0]?.definition;
  if (!definition)
    throw issue("Choose an existing template in this workspace.");
  if (conditionalThreshold(definition.routing) !== undefined)
    throw issue(
      "Create each agreement individually to enter its value for conditional routing.",
    );
  // Batches have no per-row approval: refused before anything is allocated
  // or mailed. The default is left out so every plan digest made before
  // the column existed still matches.
  const { approval_required: approval, ...digested } = definition;
  if (approval === true)
    throw issue(
      "This template needs your approval for each agreement, which a batch cannot give. Create and approve its drafts one at a time.",
    );
  return digested;
}
async function draftDigest(db: DbExecutor, id: string) {
  const e = await db.query(
    "select title,workspace_id,source_pdf_hash,tenant_record_version,tenant_routing from envelopes where id=$1",
    [id],
  );
  const s = await db.query(
    "select id,name,email,sign_order from signers where envelope_id=$1 order by sign_order",
    [id],
  );
  const f = await db.query(
    "select row_to_json(f) as row from fields f where envelope_id=$1 order by id",
    [id],
  );
  return bulkHash({ envelope: e.rows[0], signers: s.rows, fields: f.rows });
}
async function view(
  db: DbExecutor,
  id: string,
  reason: string | null = null,
  nativeReadback: BulkSendView["nativeReadback"] = "not_checked",
): Promise<BulkSendView> {
  const b = await batchRow(db, id),
    list = await rows(db, id);
  const held = list.some(
    (r) =>
      r.state === "held" ||
      r.state === "draft_intent" ||
      r.state === "send_intent",
  );
  const dispatched =
    list.every((r) => r.state === "dispatched") &&
    b.native_receipt?.snapshot.stage === "dispatched" &&
    !b.native_pending;
  return {
    batchId: id,
    nativeReadback,
    canContinue: b.cancel_requested_at === null && !held && !dispatched,
    state:
      b.cancelled_at !== null
        ? "cancelled"
        : b.cancel_requested_at !== null
          ? "cancel_pending"
          : held
            ? "held"
            : dispatched
              ? "dispatched"
              : b.native_pending || !b.native_receipt
                ? "pending"
                : "ready",
    reason,
    rowCount: list.length,
    native: b.native_receipt,
    rows: list.map((r) => ({
      position: r.position,
      state: r.state,
      envelopeId: r.envelope_id,
      businessRef:
        typeof r.issued_receipt?.businessRef === "string"
          ? r.issued_receipt.businessRef
          : null,
      reason: r.hold_reason,
    })),
  };
}
async function own(
  context: TenantContext,
  presence: SenderPresence,
  id?: string,
) {
  const proved = await proveSender(context, presence);
  if (proved.roleName !== "owner")
    throw new TenantError(
      "forbidden",
      "Only the workspace owner sends a batch.",
      403,
    );
  if (id) {
    const b = await batchRow(context.database, id);
    if (
      b.workspace_id !== presence.workspace.id ||
      b.organization_id !== proved.organizationId ||
      b.owner_address !== proved.address
    )
      throw new TenantError(
        "not_found",
        "No such batch in this workspace.",
        404,
      );
  }
  return proved;
}
function snapshot(
  batch: Batch,
  list: BatchRow[],
): Omit<BulkSnapshot, "revision"> {
  const initial = bulkEmptySnapshot(batch, list.length);
  const { revision: _, ...base } = initial;
  void _;
  const dispatched = list.filter((r) => r.state === "dispatched").length,
    prepared = list.filter((r) => r.issued_receipt !== null).length;
  const stage = list.some((r) => r.state === "held")
    ? "held"
    : dispatched === list.length
      ? "dispatched"
      : prepared > 0 || dispatched > 0
        ? "running"
        : "authorized";
  return {
    ...base,
    stage,
    prepared_count: prepared,
    dispatched_count: dispatched,
    receipts_sha256: bulkHash(
      list
        .filter((r) => r.issued_receipt || r.dispatch_receipt)
        .map((r) => ({
          position: r.position,
          draft_sha256: r.draft_sha256,
          issued: r.issued_receipt,
          dispatch: r.dispatch_receipt,
        })),
    ),
  };
}
async function authorize(
  context: TenantContext,
  db: DbExecutor,
  presence: SenderPresence,
  id: string,
) {
  const b = await batchRow(db, id),
    list = await rows(db, id),
    wanted = snapshot(b, list);
  const result = await publishBulkNative(context, db, id, presence, wanted);
  if (result.state !== "confirmed") return result;
  const { revision: _, ...actual } = result.receipt.snapshot;
  void _;
  return bulkHash(actual) === bulkHash(wanted)
    ? result
    : {
        state: "pending" as const,
        reason:
          "Prior native write reconciled; continue to record current progress",
      };
}
export type BulkFeeConsent = { confirm?: unknown; digest?: unknown };
export type BulkPaidAction = "authorize" | "send" | "cancel";

/** Read-only, exact owner review. A row's stable intent survives journal reconciliation,
 * but a changed plan, document, guests, owner, organization or signing period does not. */
async function bulkFeeReview(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
  action: BulkPaidAction,
) {
  const proved = await own(context, presence, id);
  const batch = await batchRow(context.database, id);
  if (bulkHash(batch.plan) !== batch.plan_sha256)
    throw new TenantError("mismatch", "The immutable batch plan changed.", 409);
  const list = await rows(context.database, id);
  const scope = {
    workspaceId: batch.workspace_id,
    organizationId: batch.organization_id,
    ownerAddress: proved.address,
    walletId: proved.walletId,
  };
  const row =
    action === "send"
      ? list.find((item) => item.state !== "dispatched")
      : undefined;
  if (
    action === "send" &&
    (!row?.envelope_id ||
      !["draft_ready", "record_pending", "issued"].includes(row.state))
  ) {
    throw issue(
      "Prepare the next local draft before reviewing its Mainnet fees.",
    );
  }
  const agreement = row?.envelope_id
    ? await readMainnetAgreementReview(context, presence, row.envelope_id, "bulk-send")
    : null;
  if (
    row &&
    (await draftDigest(context.database, row.envelope_id!)) !== row.draft_sha256
  ) {
    throw new TenantError(
      "mismatch",
      "This batch draft changed after allocation; nothing was authorized.",
      409,
    );
  }
  if (
    agreement &&
    (agreement.problems.length ||
      !agreement.pilotOrganizationAllowed ||
      !agreement.deliveryConfigured)
  ) {
    throw new TenantError(
      "not_ready",
      agreement.problems[0] ??
        "Configure this organization's Mainnet invitation delivery before approving this row.",
      409,
    );
  }
  const wanted =
    action === "cancel"
      ? { ...snapshot(batch, list), stage: "cancelled" as const }
      : snapshot(batch, list);
  const operation =
    action === "send"
      ? "bulk_row"
      : action === "cancel"
        ? "bulk_cancel"
        : "bulk_authorize";
  const intent = {
    batchId: id,
    planSha256: batch.plan_sha256,
    requestSha256: batch.request_sha256,
    expiresInDays: batch.plan.expiresInDays,
    ...(row
      ? {
          position: row.position,
          envelopeId: row.envelope_id,
          draftSha256: row.draft_sha256,
          agreementDigest: agreement!.digest,
          maximumBatchActions: 2,
          permittedProgress: ["prepared", "dispatched_or_held"],
        }
      : { snapshot: wanted, maximumBatchActions: 1 }),
  };
  const recipients = await Promise.all(
    list.map(async (item) => {
      if (item.private_payload)
        return { position: item.position, ...privateRow(context, batch, item) };
      if (item.envelope_id) {
        const facts = await readFacts(context.database, item.envelope_id);
        return {
          position: item.position,
          title: facts.envelope.title,
          guests: facts.signers.map(({ name, email }) => ({ name, email })),
        };
      }
      return { position: item.position, title: "Cancelled row", guests: [] };
    }),
  );
  const review = {
    action,
    batchId: id,
    digest: mainnetOperationDigest(scope, operation, {
      ...intent,
      displayedRows: recipients,
    }),
    organizationId: scope.organizationId,
    organizationName: presence.workspace.organizationName,
    expiresInDays: batch.plan.expiresInDays,
    rows: recipients,
    agreement,
    maximumBatchActions: row ? 2 : 1,
    label:
      action === "send"
        ? `Record and send agreement ${row!.position}`
        : action === "cancel"
          ? "Cancel this untouched batch"
          : "Record this batch's authorization or progress",
  };
  return {
    review,
    scope,
    operation,
    intent: { ...intent, displayedRows: recipients },
  };
}

export async function readMainnetBulkReview(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
  action: BulkPaidAction,
) {
  return (await bulkFeeReview(context, presence, id, action)).review;
}
export type MainnetBulkReview = Awaited<
  ReturnType<typeof readMainnetBulkReview>
>;

async function approveBulk(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
  action: BulkPaidAction,
  consent?: BulkFeeConsent,
) {
  const prepared = await bulkFeeReview(context, presence, id, action);
  // Every owner entry explicitly confirms the displayed intent, including a
  // continuation. The native journals decide whether it can only reconcile.
  if (consent?.confirm !== true || typeof consent.digest !== "string") {
    throw new TenantError(
      "not_ready",
      "Review and confirm this exact batch operation's Mainnet fees first.",
      409,
    );
  }
  return {
    context: await authorizeMainnetOperation(
      context,
      prepared.scope,
      prepared.operation,
      prepared.intent,
      { presence, digest: consent.digest },
    ),
    agreementDigest: prepared.review.agreement?.digest,
  };
}

/** Validated 2–10 row plan, explicit owner intent, and one separate Dual authorization. No row is sent here. */
export async function createBulkSendBatch(
  context: TenantContext,
  presence: SenderPresence,
  input: BatchInput,
): Promise<BulkSendView> {
  if (input.confirm !== true)
    throw issue(
      "Confirm this complete recipient plan and its permitted electronic use.",
    );
  if (
    typeof input.idempotencyKey !== "string" ||
    !/^[A-Za-z0-9_-]{16,80}$/.test(input.idempotencyKey)
  )
    throw issue("A stable request key is required.");
  if (
    typeof input.templateId !== "string" ||
    input.templateId.length > 100 ||
    !Array.isArray(input.rows) ||
    input.rows.length < 2 ||
    input.rows.length > 10
  )
    throw issue("Choose one template and between 2 and 10 rows.");
  if (
    typeof input.expiresInDays !== "number" ||
    !Number.isInteger(input.expiresInDays) ||
    input.expiresInDays < 1 ||
    input.expiresInDays > 60
  )
    throw issue("Choose an expiry between 1 and 60 days.");
  const proved = await own(context, presence),
    definition = await template(
      context.database,
      presence.workspace.id,
      input.templateId,
    );
  const roles = definition.roles;
  if (!Array.isArray(roles)) throw issue("Template roles cannot be read.");
  const normalized = input.rows.map((raw: unknown) => {
    if (!raw || typeof raw !== "object")
      throw issue("Each row needs a title and its guests.");
    const row = raw as { title?: unknown; guests?: unknown };
    const title = envelopeTitleSchema.safeParse(row.title);
    if (
      !title.success ||
      !Array.isArray(row.guests) ||
      row.guests.length !== roles.length ||
      !row.guests.every((g) => g && typeof g === "object")
    )
      throw issue(
        "Every row must fill each template role and have a valid title.",
      );
    const guestInput = row.guests.map((g) => ({
      name: (g as { name?: unknown }).name,
      email: (g as { email?: unknown }).email,
    }));
    const guests =
      definition.tenant_record_version === 1
        ? validateGuests(guestInput)
        : validateV2Guests(guestInput);
    return { title: title.data, guests };
  });
  if (new Set(normalized.map((r) => bulkHash(r))).size !== normalized.length)
    throw issue("Duplicate rows must be removed before sending.");
  const request = {
      templateId: input.templateId,
      expiresInDays: input.expiresInDays,
      rows: normalized,
    },
    requestHash = bulkHash(request);
  const client = await context.database.connect();
  const lock = `bulk-create:${presence.workspace.id}:${input.idempotencyKey}`;
  let held = false;
  try {
    held =
      (
        await client.query<{ held: boolean }>(
          "select pg_try_advisory_lock(hashtextextended($1,0)) as held",
          [lock],
        )
      ).rows[0]?.held === true;
    if (!held)
      throw new TenantError(
        "conflict",
        "This batch request is already in progress.",
        409,
      );
    const prior = (
      await client.query<Batch>(
        "select * from dual_bulk_batches where workspace_id=$1 and request_key=$2",
        [presence.workspace.id, input.idempotencyKey],
      )
    ).rows[0];
    if (prior) {
      if (prior.request_sha256 !== requestHash)
        throw issue(
          "This request key already belongs to a different immutable plan.",
        );
      return view(client, prior.id);
    }
    const id = randomUUID(),
      salt = randomBytes(32).toString("hex"),
      plan: BatchPlan = {
        templateId: request.templateId,
        expiresInDays: request.expiresInDays,
        rows: normalized.map((row, i) =>
          bulkHash({ salt, position: i + 1, row }),
        ),
        salt,
        templateSha256: bulkHash(definition),
      };
    await client.query("begin");
    try {
      await client.query(
        "insert into dual_bulk_batches(id,workspace_id,organization_id,owner_address,request_key,request_sha256,plan,plan_sha256,template_name,created_at,updated_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)",
        [
          id,
          presence.workspace.id,
          proved.organizationId,
          proved.address,
          input.idempotencyKey,
          requestHash,
          JSON.stringify(plan),
          bulkHash(plan),
          newPublicReceiptName(),
          context.now(),
        ],
      );
      for (let i = 0; i < plan.rows.length; i++)
        await client.query(
          "insert into dual_bulk_rows(batch_id,position,state,updated_at,private_payload,seal_key_id) values($1,$2,'planned',$3,$4,$5)",
          [
            id,
            i + 1,
            context.now(),
            sealJson(
              context.key.key,
              normalized[i],
              id,
              privatePurpose(
                proved.organizationId,
                presence.workspace.id,
                i + 1,
              ),
            ),
            context.key.keyId,
          ],
        );
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
    // No draft/mint/mail per row until the separate batch authorization is confirmed.
    return view(
      client,
      id,
      "Plan saved; continue to authorize it on Dual before any row is dispatched.",
    );
  } finally {
    if (held)
      await client.query("select pg_advisory_unlock(hashtextextended($1,0))", [
        lock,
      ]);
    client.release();
  }
}
/** One bounded owner-entry advance: at most one row, never background use of the owner's credential. */
export async function advanceBulkSendBatch(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
  action: "authorize" | "send" | "prepare" = "send",
  consent?: BulkFeeConsent,
  expectedPosition?: number,
): Promise<BulkSendView> {
  await own(context, presence, id);
  const db = await context.database.connect(),
    lock = `bulk-send:${id}`;
  let held = false;
  try {
    held =
      (
        await db.query<{ held: boolean }>(
          "select pg_try_advisory_lock(hashtextextended($1,0)) as held",
          [lock],
        )
      ).rows[0]?.held === true;
    if (!held) return view(db, id, "Another batch step is in progress.");
    let batch = await batchRow(db, id);
    if (
      batch.cancel_requested_at !== null ||
      batch.native_receipt?.snapshot.stage === "cancelled"
    ) {
      return view(
        db,
        id,
        "This batch has been withdrawn or is awaiting cancellation readback; it cannot continue.",
        "blocked",
      );
    }
    if (bulkHash(batch.plan) !== batch.plan_sha256)
      throw new TenantError(
        "mismatch",
        "The immutable batch plan changed; nothing was dispatched.",
        409,
      );
    // Remote callers can pin the reviewed row. Check it under the same lock
    // as dispatch and before any native batch authorization is submitted.
    if (expectedPosition !== undefined) {
      const next = (await rows(db, id)).find((row) => row.state !== "dispatched");
      if (next?.position !== expectedPosition)
        throw new TenantError("conflict", "The next batch row changed. Review the current batch before continuing.", 409);
    }
    const mainnet = workspaceNetwork(context.transport.bases) === "mainnet";
    let agreementDigest: string | undefined;
    if (mainnet && action !== "prepare") {
      const approved = await approveBulk(
        context,
        presence,
        id,
        action,
        consent,
      );
      context = approved.context;
      agreementDigest = approved.agreementDigest;
    }
    // Preparing a row is local only. Sending uses the already confirmed batch
    // authorization; its separately reviewed row scope covers at most the two
    // progress updates below, never another row or a replacement batch.
    const auth =
      (mainnet || action === "prepare") && action !== "authorize"
        ? batch.native_receipt && !batch.native_pending
          ? { state: "confirmed" as const, receipt: batch.native_receipt }
          : {
              state: "pending" as const,
              reason:
                "Reconcile the batch authorization before preparing or sending a row.",
            }
        : await authorize(context, db, presence, id);
    if (auth.state !== "confirmed") return view(db, id, auth.reason);
    batch = await batchRow(db, id);
    await proveBulkNative(context, batch, auth.receipt);
    if (action === "authorize") return view(db, id, null, "verified");
    const all = await rows(db, id);
    const row = all.find((r) => r.state !== "dispatched");
    if (!row) return view(db, id);
    if (row.state === "held") return view(db, id, row.hold_reason);
    if (row.state === "draft_intent" || row.state === "send_intent") {
      await db.query(
        "update dual_bulk_rows set state='held',hold_reason=$3,updated_at=$4 where batch_id=$1 and position=$2",
        [
          id,
          row.position,
          `${row.state}: interrupted outcome requires exact manual reconciliation; no retry`,
          context.now(),
        ],
      );
      if (!mainnet && action !== "prepare")
        await authorize(context, db, presence, id);
      return view(db, id, "An interrupted row is held; it was not retried.");
    }
    if (row.state === "planned") {
      const planRow = privateRow(context, batch, row);
      if (
        bulkHash(
          await template(db, batch.workspace_id, batch.plan.templateId),
        ) !== batch.plan.templateSha256
      )
        throw new TenantError(
          "mismatch",
          "The reusable template changed; no draft was created.",
          409,
        );
      await db.query(
        "update dual_bulk_rows set state='draft_intent',updated_at=$3 where batch_id=$1 and position=$2",
        [id, row.position, context.now()],
      );
      try {
        const made = await createTenantDraftFromTemplate(
          context,
          presence,
          batch.plan.templateId,
          planRow,
        );
        row.envelope_id = made.envelopeId;
        if (
          bulkHash(
            await template(db, batch.workspace_id, batch.plan.templateId),
          ) !== batch.plan.templateSha256
        ) {
          throw new Error(
            "Template changed during allocation; hold the allocated draft for reconciliation",
          );
        }
        row.draft_sha256 = await draftDigest(db, made.envelopeId);
        row.state = "draft_ready";
        await db.query(
          "update dual_bulk_rows set state='draft_ready',envelope_id=$3,draft_sha256=$4,private_payload=null,updated_at=$5 where batch_id=$1 and position=$2",
          [id, row.position, made.envelopeId, row.draft_sha256, context.now()],
        );
      } catch {
        await db.query(
          "update dual_bulk_rows set state='held',envelope_id=coalesce(envelope_id,$4),private_payload=case when $4::text is not null then null else private_payload end,hold_reason='draft_intent: allocation outcome requires reconciliation; no retry',updated_at=$3 where batch_id=$1 and position=$2",
          [id, row.position, context.now(), row.envelope_id],
        );
        return view(db, id, "Draft allocation held.");
      }
    }
    if (action === "prepare")
      return view(
        db,
        id,
        mainnet
          ? "Local draft prepared. Review this agreement's document, guests and Mainnet fees before recording and sending."
          : "Local draft prepared. Review it before recording and sending.",
        "verified",
      );
    if (!row.envelope_id) throw new Error("Batch row has no envelope");
    if (row.state === "draft_ready" || row.state === "record_pending") {
      if ((await draftDigest(db, row.envelope_id)) !== row.draft_sha256)
        throw new TenantError(
          "mismatch",
          "This batch draft changed after allocation; nothing was recorded.",
          409,
        );
      await db.query(
        "update dual_bulk_rows set state='record_pending',updated_at=$3 where batch_id=$1 and position=$2",
        [id, row.position, context.now()],
      );
      const issued = await recordAgreement(
        context,
        presence,
        row.envelope_id,
        agreementDigest,
      );
      if (issued.issued !== "confirmed")
        return view(
          db,
          id,
          "This row's native issuance is pending; no email was sent.",
        );
      const agreement = await readTenantAgreement(
        context.database,
        row.envelope_id,
      );
      if (!agreement) throw new Error("Missing issued agreement");
      if (!(await readIssuedNow(context, agreement)).ok)
        return view(
          db,
          id,
          "This row's exact issuance could not be freshly proved.",
        );
      const write = latestWrite(
        await readTenantWrites(context.database, row.envelope_id),
        "issued",
      );
      row.issued_receipt = {
        businessRef: agreement.businessRef,
        objectId: agreement.objectId,
        templateId: agreement.templateId,
        actionId: write?.resultId,
        nonce: write?.nonce,
        manifestSha256: agreement.manifestSha256,
        sourceSha256: agreement.sourceSha256,
      };
      row.state = "issued";
      await db.query(
        "update dual_bulk_rows set state='issued',issued_receipt=$3,updated_at=$4 where batch_id=$1 and position=$2",
        [id, row.position, JSON.stringify(row.issued_receipt), context.now()],
      );
    }
    // A resumed issued row must still be the immutable draft this plan allocated.
    // The regular send path additionally checks its recorded manifest and source.
    if ((await draftDigest(db, row.envelope_id)) !== row.draft_sha256) {
      throw new TenantError(
        "mismatch",
        "This batch draft changed after allocation; no invitation was sent.",
        409,
      );
    }
    const prepared = await authorize(context, db, presence, id);
    if (prepared.state !== "confirmed") return view(db, id, prepared.reason);
    batch = await batchRow(db, id);
    await proveBulkNative(context, batch, prepared.receipt);
    if (
      prepared.receipt.snapshot.stage !== "running" ||
      prepared.receipt.snapshot.prepared_count < row.position
    )
      throw new Error("Batch does not authorize this row dispatch");
    // Last canonical batch gate precedes the existing tenant send path, which
    // independently re-reads this agreement's issuance/manifest before mail.
    await db.query(
      "update dual_bulk_rows set state='send_intent',updated_at=$3 where batch_id=$1 and position=$2",
      [id, row.position, context.now()],
    );
    try {
      const sent = await sendAgreement(context, presence, row.envelope_id, {
        confirm: true,
        expiresInDays: batch.plan.expiresInDays,
      });
      const delivery =
        sent.deliveries?.map((d) => ({
          position: d.position,
          state: d.outcome,
        })) ??
        (sent.delivery
          ? [{ position: 1, state: sent.delivery }]
          : [{ position: 1, state: "sent" }]);
      const uncertain = delivery.some((d) => d.state !== "sent");
      const receipt = {
        envelope_sha256: bulkHash(row.envelope_id),
        delivery,
        expiresAt: sent.expiresAt,
      };
      await db.query(
        "update dual_bulk_rows set state=$3,dispatch_receipt=$4,hold_reason=$5,updated_at=$6 where batch_id=$1 and position=$2",
        [
          id,
          row.position,
          uncertain ? "held" : "dispatched",
          JSON.stringify(receipt),
          uncertain
            ? "Invitation delivery was not confirmed; inspect existing agreement, never resend batch row"
            : null,
          context.now(),
        ],
      );
    } catch {
      await db.query(
        "update dual_bulk_rows set state='held',hold_reason='send_intent: dispatch outcome requires exact reconciliation; no retry',updated_at=$3 where batch_id=$1 and position=$2",
        [id, row.position, context.now()],
      );
    }
    const completed = await authorize(context, db, presence, id);
    return view(
      db,
      id,
      completed.state === "pending" ? completed.reason : null,
    );
  } finally {
    if (held)
      await db.query("select pg_advisory_unlock(hashtextextended($1,0))", [
        lock,
      ]);
    db.release();
  }
}
/** Withdraw a confirmed, untouched plan. Repeated cancellation only reads/reconciles. */
export async function cancelBulkSendBatch(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
  confirm: unknown,
  consent?: BulkFeeConsent,
): Promise<BulkSendView> {
  if (confirm !== true)
    throw issue("Confirm withdrawal of the entire unsent batch.");
  await own(context, presence, id);
  const db = await context.database.connect(),
    lock = `bulk-send:${id}`;
  let held = false;
  try {
    held =
      (
        await db.query<{ held: boolean }>(
          "select pg_try_advisory_lock(hashtextextended($1,0)) as held",
          [lock],
        )
      ).rows[0]?.held === true;
    if (!held)
      throw new TenantError(
        "conflict",
        "Another batch step is in progress; cancellation has not been accepted.",
        409,
      );
    let batch = await batchRow(db, id);
    const all = await rows(db, id);
    if (
      all.length !== batch.plan.rows.length ||
      all.some(
        (r) =>
          r.state !== "planned" ||
          r.envelope_id !== null ||
          r.draft_sha256 !== null ||
          r.issued_receipt !== null ||
          r.dispatch_receipt !== null,
      )
    ) {
      throw new TenantError(
        "conflict",
        "Only a batch whose rows have never begun processing can be cancelled.",
        409,
      );
    }
    if (bulkHash(batch.plan) !== batch.plan_sha256)
      throw new TenantError(
        "mismatch",
        "The immutable batch plan changed.",
        409,
      );
    if (workspaceNetwork(context.transport.bases) === "mainnet") {
      if (
        batch.cancelled_at !== null &&
        batch.native_receipt?.snapshot.stage === "cancelled" &&
        !batch.native_pending
      ) {
        await proveBulkNative(context, batch, batch.native_receipt);
        return view(db, id, null, "verified");
      }
      context = (await approveBulk(context, presence, id, "cancel", consent))
        .context;
    }
    const firstRequest = batch.cancel_requested_at === null;
    if (firstRequest) {
      if (
        batch.native_pending ||
        !batch.native_receipt ||
        batch.native_receipt.snapshot.stage !== "authorized" ||
        batch.native_receipt.snapshot.prepared_count !== 0 ||
        batch.native_receipt.snapshot.dispatched_count !== 0 ||
        batch.native_receipt.snapshot.receipts_sha256 !== bulkHash([])
      ) {
        throw new TenantError(
          "conflict",
          "Cancellation requires the existing confirmed native authorization of an untouched batch.",
          409,
        );
      }
      await proveBulkNative(context, batch, batch.native_receipt);
      // Autocommit before prepare/execute: even a crash before native intent is
      // saved must block send. That exceptional gap is held for reconciliation.
      await db.query(
        "update dual_bulk_batches set cancel_requested_at=$2,cancel_authorization=$3,updated_at=$2 where id=$1",
        [id, context.now(), JSON.stringify(batch.native_receipt)],
      );
      batch = await batchRow(db, id);
    }
    const prior = batch.cancel_authorization;
    if (!prior || prior.snapshot.stage !== "authorized")
      throw new Error("Cancellation authorization receipt missing");
    const { revision: _, ...base } = prior.snapshot;
    void _;
    const wanted = { ...base, stage: "cancelled" as const };
    // No second issuance is permitted once a cancellation request was recorded.
    // Pending native intents may only reconcile; confirmed cancellation may only read.
    if (firstRequest || batch.native_pending) {
      if (
        batch.native_pending &&
        batch.native_pending.snapshot.stage !== "cancelled"
      )
        throw new Error("Unexpected native intent during cancellation");
      try {
        const result = await publishBulkNative(
          context,
          db,
          id,
          presence,
          wanted,
        );
        if (result.state !== "confirmed")
          return view(db, id, result.reason, "blocked");
      } catch {
        return view(
          db,
          id,
          "Cancellation outcome is unresolved. Dispatch remains blocked; repeat cancellation only reconciles.",
          "blocked",
        );
      }
      batch = await batchRow(db, id);
    }
    const receipt = batch.native_receipt;
    if (
      batch.native_pending ||
      !receipt ||
      receipt.snapshot.stage !== "cancelled"
    ) {
      return view(
        db,
        id,
        "Cancellation intent is held without exact native confirmation; it will not be issued again.",
        "blocked",
      );
    }
    const { revision, ...actual } = receipt.snapshot;
    if (
      bulkHash(actual) !== bulkHash(wanted) ||
      revision !== prior.snapshot.revision + 1 ||
      receipt.objectId !== prior.objectId ||
      receipt.templateId !== prior.templateId ||
      receipt.previousStateHash !== prior.stateHash
    ) {
      return view(
        db,
        id,
        "Cancellation receipt does not match the original authorization.",
        "blocked",
      );
    }
    try {
      await proveBulkNative(context, batch, receipt);
    } catch {
      return view(
        db,
        id,
        "Cancellation readback is unavailable or mismatched; private pending rows have been retained.",
        "blocked",
      );
    }
    if (batch.cancelled_at === null) {
      await db.query("begin");
      try {
        await db.query(
          "update dual_bulk_rows set private_payload=null,updated_at=$2 where batch_id=$1",
          [id, context.now()],
        );
        await db.query(
          "update dual_bulk_batches set cancelled_at=$2,updated_at=$2 where id=$1",
          [id, context.now()],
        );
        await db.query("commit");
      } catch (error) {
        await db.query("rollback");
        throw error;
      }
    }
    return view(db, id, null, "verified");
  } finally {
    if (held)
      await db.query("select pg_advisory_unlock(hashtextextended($1,0))", [
        lock,
      ]);
    db.release();
  }
}

/** Owner inspection with fresh public native proof; cached history alone is never authority. */
export async function readBulkSendBatch(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
) {
  await own(context, presence, id);
  const batch = await batchRow(context.database, id);
  if (
    !batch.native_receipt ||
    batch.native_pending ||
    (batch.cancel_requested_at !== null && batch.cancelled_at === null)
  ) {
    return view(
      context.database,
      id,
      "Native authorization is absent or pending.",
      "blocked",
    );
  }
  try {
    await proveBulkNative(context, batch, batch.native_receipt);
    return view(context.database, id, null, "verified");
  } catch {
    return view(
      context.database,
      id,
      "Native batch readback is unavailable or mismatched; continuation stays blocked.",
      "blocked",
    );
  }
}
