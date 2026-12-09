import { authorizedAgreementContext } from "./mainnet-authority.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { receiptMetadata } from "../dual-workspace/public-receipt-name.ts";
import { createHash } from "node:crypto";
import type { DbExecutor } from "../db/connection.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  approvalRouteIdentity,
  approvalRouteSha256,
  assertManifestUnchanged,
  frozenApprovalOf,
  keptApprovalRouteOf,
  readFacts,
  sameApprovalRoute,
  TENANT_MEMBER_APPROVAL_POLICY,
  TENANT_ROUTE_APPROVAL_POLICY,
  verifiedSourceSha256,
  type TenantApprovalRouteStep,
  type TenantApprovalSetting,
  type TenantRouteApprovalSetting,
} from "./agreement.ts";
import { proveApprover, type ApproverPresence } from "./approvers.ts";
import {
  proveSender,
  sessionCredential,
  type SenderPresence,
  withSession,
} from "./authority.ts";
import { callTenantDual } from "./client.ts";
import type { TenantContext } from "./context.ts";
import {
  parseActionLogs,
  parseBalanceAmount,
  parseExecuted,
  parseObjectHistory,
  parsePublicObject,
  parsePublicTemplate,
  type TenantTemplateRead,
} from "./contract.ts";
import { requireTenantEnvelope, type TenantEnvelopeRow } from "./draft.ts";
import { prepareExplicit } from "./ledger.ts";
import { readNativeTemplateMatches } from "./native-template-lookup.ts";
import { TenantError, tenantRecordOf } from "./protocol.ts";
import { readIssuedNow } from "./record.ts";
import { sha256Hex } from "./snapshot.ts";
import {
  latestWrite,
  readOwnTenantAgreement,
  readTenantWrites,
  type TenantAgreement,
} from "./store.ts";

// Approval of an agreement drafted from an approval template
// (db/migrations/…_dual_tenant_template_approval.sql, …_named_approval.sql,
// …_approval_route.sql). The draft's setting is seeded with it and frozen
// into its private manifest at Record on Dual. Once Dual shows the issued
// record, its decider approves or rejects that exact issued PDF: the
// decision is minted once, with the decider's own session, on a one-supply
// mint-only template of its own.
//
// - owner-v1: the workspace owner decides. The decision commits the
//   organization, owner, agreement object, issuing action, source and
//   manifest digests, frozen template digest and policy.
// - member-v1: the one accepted member the template names decides, with
//   their own account, proved by Dual at their decision; nobody else, the
//   owner included. The decision commits the same, the issuer and the
//   approver apart: the frozen wallet and membership, and the approver's
//   account address, which their own session proved and which was kept
//   before anything was written.
// - route-v1: an ordered route of 2 to 5 distinct approvers decides, one
//   step after another, each step exactly as a member-v1 decision is made
//   (or, for the owner's step, an owner-v1 one): its own approver, their own
//   session and their own one-supply template, intent first and only read
//   back after. Each step commits the whole frozen route, its own place in
//   it, its approver, and the step before it (the issued record for the
//   first, the previous step's kept approval, by its action, for every
//   other), so no step stands in for another and none can be moved. A step
//   is decided only once every step before it is read back from Dual afresh,
//   in order, and Send only once every step is.
//
// None carries a name, an email or the document. Intent is committed before
// the one execute; an uncertain outcome is only ever read back. Send opens
// only for an approval read back exactly, and a rejection is final for the
// issued draft.
export const APPROVAL_SCHEMA = "signudoc-template-approval-v1";
export const MEMBER_APPROVAL_SCHEMA = "signudoc-member-approval-v1";
export const ROUTE_APPROVAL_SCHEMA = "signudoc-route-approval-v1";
const ACTIONS = [{ access: { type: "private" }, name: "mint" }];
const hash = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

export type ApprovalDecision = "approved" | "rejected";
type Committed = {
  business_ref: string;
  organization_id: string;
  agreement_object_id: string;
  issued_action_id: string;
  issued_data_hash: string;
  source_sha256: string;
  manifest_sha256: string;
  template_sha256: string;
  decision: "pending" | ApprovalDecision;
};
/**
 * What a route step's decision rests on: the issued record, for its first
 * step; the previous step's kept approval, by its action, for every other.
 */
type Prior = {
  actionId: string;
  hash: string;
  kind: "approval" | "issued";
  objectId: string;
};
export type ApprovalSnapshot =
  | (Committed & {
      schema: typeof APPROVAL_SCHEMA;
      owner_address: string;
      approval_policy: string;
    })
  | (Committed & {
      schema: typeof MEMBER_APPROVAL_SCHEMA;
      issuer_address: string;
      approver_address: string;
      approver_assignment_sha256: string;
      approval_policy: typeof TENANT_MEMBER_APPROVAL_POLICY;
    })
  | (Committed & {
      schema: typeof ROUTE_APPROVAL_SCHEMA;
      approval_policy: typeof TENANT_ROUTE_APPROVAL_POLICY;
      issuer_address: string;
      approver_address: string;
      approver_assignment_sha256: string;
      route_sha256: string;
      step: number;
      step_count: number;
      step_kind: "member" | "owner";
      prior_kind: Prior["kind"];
      prior_action_id: string;
      prior_object_id: string;
      prior_hash: string;
    });
export type ApprovalReceipt = {
  templateId: string;
  objectId: string;
  actionId: string;
  nonce: number;
  stateHash: string;
  stateChangeId: string;
  snapshot: ApprovalSnapshot;
};
/**
 * What Send keeps of the approval it just read back: an agreement's one
 * decision, or every step of its route, in order.
 */
export type ApprovalProof = ApprovalReceipt | { route: ApprovalReceipt[] };
type ApprovalIntent = {
  action: Record<string, unknown>;
  nonce: number;
  snapshot: ApprovalSnapshot;
};
/**
 * One decision as it is kept: an agreement's own (owner-v1, member-v1, in
 * dual_tenant_approvals, step null), or one step of its route (route-v1, in
 * dual_tenant_approval_steps). Both are made, read back and kept the same way.
 */
type DecisionRow = {
  envelope_id: string;
  /** Null for an agreement's own decision; 1 to 5 for a step of its route. */
  step: number | null;
  /** Who decides a route step; null for an agreement's own decision. */
  kind: "member" | "owner" | null;
  policy: string;
  native_template_name: string;
  native_template_id: string | null;
  template_dispatched: boolean;
  decision: ApprovalDecision | null;
  intent: ApprovalIntent | null;
  action_id: string | null;
  receipt: ApprovalReceipt | null;
  approver_wallet_id: string | null;
  approver_member_id: string | null;
  approver_label: string | null;
  approver_address: string | null;
};
type ApprovalRow = DecisionRow & {
  step: null;
  kind: null;
  template_sha256: string;
  /** route-v1 only: the route as the draft keeps it. */
  approval_route: unknown;
};
type StepRow = DecisionRow & { step: number; kind: "member" | "owner" };
type SlotKey = Pick<DecisionRow, "envelope_id" | "step">;

/** One step of a route as the agreement page shows it. */
export type TenantApprovalRouteStepView = {
  step: number;
  /** Who decides it: the owner, or the member as Dual listed them when the draft was made. */
  approver: { kind: "owner" } | { kind: "member"; label: string };
  state:
    | "waiting"
    | "awaiting-decision"
    | "pending"
    | "approved"
    | "rejected"
    | "closed"
    | "unavailable";
  objectId: string | null;
  actionId: string | null;
  /** Whether the person viewing is the one who decides it. */
  yours: boolean;
};
export type TenantApprovalView = null | {
  state:
    | "awaiting-issuance"
    | "awaiting-decision"
    | "pending"
    | "approved"
    | "rejected"
    | "unavailable";
  objectId: string | null;
  actionId: string | null;
  /** A named approval's member, as Dual listed them; null when the owner decides. */
  approver?: { label: string } | null;
  /** Whether the person viewing may approve or reject it now. */
  canDecide?: boolean;
  /** Whether the named member can read back their pending decision. */
  canCheck?: boolean;
  /**
   * route-v1 only: every step, in order, and the one reviewing now (null
   * before the agreement is recorded and once the route has ended).
   */
  route?: { current: number | null; steps: TenantApprovalRouteStepView[] };
};
/** Who is looking: the role and wallet their session was proved with. */
export type ApprovalViewer = { role: "member" | "owner"; walletId: string | null };

const DECISION_COLUMNS = `native_template_name, native_template_id, template_dispatched,
  decision, intent, action_id, receipt, approver_wallet_id, approver_member_id,
  approver_label, approver_address`;
const APPROVAL_COLUMNS = `envelope_id, NULL::int AS step, NULL::text AS kind, policy,
  template_sha256, ${DECISION_COLUMNS}, to_jsonb(a) -> 'approval_route' AS approval_route`;
const STEP_COLUMNS = `envelope_id, step::int AS step, kind,
  '${TENANT_ROUTE_APPROVAL_POLICY}' AS policy, ${DECISION_COLUMNS}`;

async function readRow(
  database: DbExecutor,
  envelopeId: string,
  lock = false,
): Promise<ApprovalRow | null> {
  // The route through to_jsonb, so this reads the same before its column
  // exists (…_dual_tenant_approval_route.sql): none.
  return (
    (
      await database.query<ApprovalRow>(
        `SELECT ${APPROVAL_COLUMNS}
         FROM dual_tenant_approvals a WHERE envelope_id = $1${lock ? " FOR SHARE" : ""}`,
        [envelopeId],
      )
    ).rows[0] ?? null
  );
}

/** A route-v1 draft's steps, in order. */
async function readSteps(
  database: DbExecutor,
  envelopeId: string,
  lock = false,
): Promise<StepRow[]> {
  return (
    await database.query<StepRow>(
      `SELECT ${STEP_COLUMNS}
       FROM dual_tenant_approval_steps WHERE envelope_id = $1
       ORDER BY step${lock ? " FOR SHARE" : ""}`,
      [envelopeId],
    )
  ).rows;
}

async function readSlot(
  database: DbExecutor,
  slot: SlotKey,
): Promise<DecisionRow | null> {
  if (slot.step === null) {
    return readRow(database, slot.envelope_id);
  }

  return (
    (await readSteps(database, slot.envelope_id)).find(
      (step) => step.step === slot.step,
    ) ?? null
  );
}

const tableOf = (slot: SlotKey) =>
  slot.step === null ? "dual_tenant_approvals" : "dual_tenant_approval_steps";

/**
 * Keeps one value of a decision once: only where it is still unset (exactly
 * the update an agreement's own decision always made). The row count says
 * whether this write kept it.
 */
async function keepOnce(
  database: DbExecutor,
  slot: SlotKey,
  column:
    | "action_id"
    | "approver_address"
    | "native_template_id"
    | "receipt"
    | "template_dispatched",
  value: unknown,
  now: number,
): Promise<number> {
  const unset =
    column === "template_dispatched"
      ? "template_dispatched = false"
      : `${column} IS NULL`;
  const result = await database.query(
    `UPDATE ${tableOf(slot)} SET ${column} = $2, updated_at = $3
     WHERE envelope_id = $1 AND ${unset}${slot.step === null ? "" : " AND step = $4"}`,
    slot.step === null
      ? [slot.envelope_id, value, now]
      : [slot.envelope_id, value, now, slot.step],
  );

  return result.rowCount ?? 0;
}

const held = (code: TenantError["code"], message: string, status = 409) =>
  new TenantError(code, message, status);

const ROUTE_MISMATCH =
  "This agreement's approval route does not match what was recorded on Dual. Nothing was sent; stop and investigate.";

/** A route-v1 draft's steps are exactly its frozen route, one for each, in order. */
const stepsFollow = (
  route: readonly TenantApprovalRouteStep[],
  steps: readonly StepRow[],
) =>
  steps.length === route.length &&
  steps.every((step, index) => {
    const frozen = route[index]!;

    return (
      step.step === index + 1 &&
      step.kind === frozen.kind &&
      (frozen.kind === "owner"
        ? step.approver_wallet_id === null && step.approver_member_id === null
        : step.approver_wallet_id === frozen.walletId &&
          step.approver_member_id === frozen.memberId)
    );
  });

/**
 * The approval an agreement must have: from its frozen manifest and its
 * draft's setting, which must agree, the named approver included. Null only
 * when neither names one, so losing the local row can never open Send. A
 * route must also be the one the draft keeps and, where its steps are given,
 * exactly those steps.
 */
function requiredApproval(
  agreement: Pick<TenantAgreement, "manifest" | "manifestSha256">,
  row: ApprovalRow | null,
  steps?: readonly StepRow[],
): TenantApprovalSetting | null {
  if (sha256Hex(agreement.manifest) !== agreement.manifestSha256) {
    throw held("mismatch", "The frozen agreement no longer matches its recorded digest.");
  }
  const frozen = frozenApprovalOf(agreement.manifest);

  if (!frozen && !row) {
    return null;
  }

  if (
    !frozen ||
    !row ||
    row.policy !== frozen.policy ||
    row.template_sha256 !== frozen.templateSha256 ||
    (frozen.policy === TENANT_MEMBER_APPROVAL_POLICY
      ? row.approver_wallet_id !== frozen.approverWalletId ||
        row.approver_member_id !== frozen.approverMemberId
      : row.approver_wallet_id !== null || row.approver_member_id !== null)
  ) {
    throw held(
      "mismatch",
      "This agreement's approval record does not match what was recorded on Dual. Nothing was sent; stop and investigate.",
    );
  }

  if (frozen.policy === TENANT_ROUTE_APPROVAL_POLICY) {
    const kept = keptApprovalRouteOf(row.approval_route);

    if (
      !kept ||
      !sameApprovalRoute(approvalRouteIdentity(kept), frozen.route) ||
      (steps !== undefined && !stepsFollow(frozen.route, steps))
    ) {
      throw held("mismatch", ROUTE_MISMATCH);
    }
  }

  return frozen;
}

/** The account a decision must be minted by, held by and read back for. */
const actorOf = (snapshot: ApprovalSnapshot) =>
  snapshot.schema === APPROVAL_SCHEMA
    ? snapshot.owner_address
    : snapshot.approver_address;

/** What every decision on an issued agreement commits to, still pending. */
async function committedOf(
  database: DbExecutor,
  agreement: TenantAgreement,
  templateSha256: string,
): Promise<Committed> {
  const issued = latestWrite(
    await readTenantWrites(database, agreement.envelopeId),
    "issued",
  );

  if (
    issued?.settled !== "confirmed" ||
    !issued.resultId ||
    !issued.dataHash ||
    !agreement.objectId
  ) {
    throw held(
      "not_ready",
      "Record this agreement on Dual, and wait for its issued record, before approving or rejecting it.",
    );
  }

  return {
    business_ref: agreement.businessRef,
    organization_id: agreement.organizationId,
    agreement_object_id: agreement.objectId,
    issued_action_id: issued.resultId,
    issued_data_hash: issued.dataHash,
    source_sha256: agreement.sourceSha256,
    manifest_sha256: agreement.manifestSha256,
    template_sha256: templateSha256,
    decision: "pending",
  };
}

/**
 * The decision's exact commitments, still pending: from the frozen setting,
 * the confirmed issued record and, for a named approval, the approver's
 * address their own session proved and this app kept. Never from a receipt.
 */
async function bindingOf(
  database: DbExecutor,
  agreement: TenantAgreement,
  approval: Exclude<TenantApprovalSetting, TenantRouteApprovalSetting>,
  row: DecisionRow,
): Promise<ApprovalSnapshot> {
  const committed = await committedOf(database, agreement, approval.templateSha256);

  if (approval.policy !== TENANT_MEMBER_APPROVAL_POLICY) {
    return {
      ...committed,
      schema: APPROVAL_SCHEMA,
      owner_address: agreement.ownerAddress.toLowerCase(),
      approval_policy: approval.policy,
    };
  }

  const issuer = agreement.ownerAddress.toLowerCase();

  if (!row.approver_address || row.approver_address === issuer) {
    throw held(
      "not_ready",
      "The named approver has not decided with their own account yet. Nothing was sent.",
    );
  }

  return {
    ...committed,
    schema: MEMBER_APPROVAL_SCHEMA,
    issuer_address: issuer,
    approver_address: row.approver_address,
    approver_assignment_sha256: sha256Hex(
      Buffer.from(`${agreement.businessRef}:${approval.approverWalletId}:${approval.approverMemberId}`),
    ),
    approval_policy: approval.policy,
  };
}

/**
 * A route step's exact commitments, still pending: the whole frozen route,
 * this step and who decides it (the owner, or the member's address their
 * own session proved and this app kept), and the step before it. Never from
 * a receipt of its own.
 */
function routeStepBinding(
  committed: Committed,
  agreement: TenantAgreement,
  approval: TenantRouteApprovalSetting,
  step: StepRow,
  prior: Prior,
): ApprovalSnapshot {
  const issuer = agreement.ownerAddress.toLowerCase();
  const member = step.kind === "member";

  if (member && (!step.approver_address || step.approver_address === issuer)) {
    throw held(
      "not_ready",
      `The approver at step ${String(step.step)} has not decided with their own account yet. Nothing was sent.`,
    );
  }

  return {
    ...committed,
    schema: ROUTE_APPROVAL_SCHEMA,
    approval_policy: TENANT_ROUTE_APPROVAL_POLICY,
    issuer_address: issuer,
    approver_address: member ? step.approver_address! : issuer,
    approver_assignment_sha256: sha256Hex(
      Buffer.from(
        member
          ? `${agreement.businessRef}:${step.approver_wallet_id}:${step.approver_member_id}`
          : `${agreement.businessRef}:owner:${agreement.walletId}`,
      ),
    ),
    route_sha256: approvalRouteSha256(agreement.businessRef, approval.route),
    step: step.step,
    step_count: approval.route.length,
    step_kind: step.kind,
    prior_kind: prior.kind,
    prior_action_id: prior.actionId,
    prior_object_id: prior.objectId,
    prior_hash: prior.hash,
  };
}

const templateMetadata = (row: DecisionRow) => receiptMetadata(row.native_template_name, {
  category: "signudoc-approval",
  name: row.native_template_name,
  description:
    row.policy === TENANT_ROUTE_APPROVAL_POLICY
      ? "Approval route decision for one issued agreement"
      : row.policy === TENANT_MEMBER_APPROVAL_POLICY
        ? "Named approver's decision for one issued agreement"
        : "Owner approval decision for one issued agreement",
});

function templateMatches(
  t: TenantTemplateRead,
  row: DecisionRow,
  pending: ApprovalSnapshot,
  minted: number,
  privateView = false,
) {
  return (
    t.name === row.native_template_name &&
    t.maxSupply === 1 &&
    t.mintedCount === minted &&
    same(t.rawActions, ACTIONS) &&
    Object.entries(templateMetadata(row)).every(
      ([key, value]) => t.metadata?.[key] === value,
    ) &&
    same(t.custom, pending) &&
    (!privateView ||
      (t.owner?.toLowerCase() === actorOf(pending) &&
        same(
          [...(t.publicCustom ?? [])].sort(),
          Object.keys(pending).sort(),
        )))
  );
}

async function read(
  context: Pick<TenantContext, "transport">,
  operation:
    | "publicObject"
    | "publicTemplate"
    | "publicActionLogs"
    | "publicObjectHistory",
  params?: { objectId?: string; templateId?: string },
  query?: Record<string, string>,
) {
  const out = await callTenantDual(
    operation,
    {
      credential: { kind: "none" },
      ...(params ? { params } : {}),
      ...(query ? { query } : {}),
    },
    context.transport,
  );
  if (out.kind !== "ok") throw new Error("Native approval read unavailable");
  return out.json;
}

/**
 * Fresh public reads only: the object, its template, the one mint and the
 * object's whole history are exactly the decision expected, held and signed
 * by its decider, with no state change since. Throws on anything else.
 */
async function proveApproval(
  context: Pick<TenantContext, "transport">,
  row: DecisionRow,
  expected: ApprovalSnapshot,
  receipt: ApprovalReceipt,
): Promise<void> {
  const owner = actorOf(expected);
  const pending: ApprovalSnapshot = { ...expected, decision: "pending" };
  const [o, t, a, h] = await Promise.all([
    read(context, "publicObject", { objectId: receipt.objectId }),
    read(context, "publicTemplate", { templateId: receipt.templateId }),
    read(context, "publicActionLogs", undefined, {
      id: receipt.actionId,
      limit: "1",
    }),
    read(
      context,
      "publicObjectHistory",
      { objectId: receipt.objectId },
      { limit: "2" },
    ),
  ]);
  const object = parsePublicObject(o),
    template = parsePublicTemplate(t),
    actions = parseActionLogs(a),
    history = parseObjectHistory(h),
    action = actions[0],
    affected = action?.affected[0],
    mint = history.changes[0];
  if (
    expected.decision === "pending" ||
    !same(receipt.snapshot, expected) ||
    row.native_template_id !== receipt.templateId ||
    object.id !== receipt.objectId ||
    object.templateId !== receipt.templateId ||
    object.owner.toLowerCase() !== owner ||
    object.nonce !== 1 ||
    object.stateHash !== receipt.stateHash ||
    !same(object.custom, expected) ||
    template.id !== receipt.templateId ||
    !templateMatches(template, row, pending, 1) ||
    actions.length !== 1 ||
    !action ||
    action.id !== receipt.actionId ||
    action.name !== "mint" ||
    action.status !== "completed" ||
    action.nonce !== receipt.nonce ||
    action.account?.toLowerCase() !== owner ||
    action.dataHash !== `0x${hash({ custom: expected })}` ||
    action.affected.length !== 1 ||
    !affected ||
    affected.id !== receipt.objectId ||
    affected.templateId !== receipt.templateId ||
    affected.nextStateHash !== receipt.stateHash ||
    affected.stateChangeId !== receipt.stateChangeId ||
    action.params.templateId !== receipt.templateId ||
    action.params.num !== 1 ||
    history.changes.length !== 1 ||
    history.more ||
    !mint ||
    mint.actionId !== receipt.actionId ||
    mint.actionName !== "mint" ||
    mint.objectId !== receipt.objectId ||
    mint.currentOwner?.toLowerCase() !== owner ||
    mint.prevNonce !== 0 ||
    mint.nextNonce !== 1 ||
    mint.id !== receipt.stateChangeId ||
    mint.nextStateHash !== receipt.stateHash
  )
    throw new Error("Native approval exact readback mismatch");
}

type Settled =
  | { state: "confirmed"; receipt: ApprovalReceipt }
  | { state: "pending"; reason: string };

/**
 * The account a committed intent is read back for: the owner's, or the
 * named approver's address as kept for the draft (or for the route step),
 * which the intent must name. Throws when they differ.
 */
function intentActor(row: DecisionRow, intent: ApprovalIntent): string {
  const snapshot = intent.snapshot;
  const actor = actorOf(snapshot);

  if (row.step !== null) {
    // A route step: its own schema, place and decider, never another's.
    if (
      snapshot.schema !== ROUTE_APPROVAL_SCHEMA ||
      snapshot.step !== row.step ||
      snapshot.step_kind !== row.kind ||
      (row.kind === "member"
        ? !row.approver_address ||
          actor !== row.approver_address ||
          actor === snapshot.issuer_address
        : actor !== snapshot.issuer_address)
    )
      throw new Error("The decision's account is not the one kept for it");
    return actor;
  }

  const member = row.policy === TENANT_MEMBER_APPROVAL_POLICY;
  if (
    snapshot.schema === ROUTE_APPROVAL_SCHEMA ||
    member !== (snapshot.schema === MEMBER_APPROVAL_SCHEMA) ||
    (member && (!row.approver_address || actor !== row.approver_address))
  )
    throw new Error("The decision's account is not the one kept for it");
  return actor;
}

/** Read-only: finds the committed intent's one mint and keeps it once proven. Never executes. */
async function reconcile(
  context: TenantContext,
  row: DecisionRow,
): Promise<Settled> {
  const intent = row.intent;
  if (!intent) return { state: "pending", reason: "No decision" };
  if (row.receipt) return { state: "confirmed", receipt: row.receipt };
  try {
    const actor = intentActor(row, intent);
    const logs = parseActionLogs(
      await read(
        context,
        "publicActionLogs",
        undefined,
        row.action_id
          ? { id: row.action_id, limit: "1" }
          : {
              account: actor,
              limit: "25",
              order: "desc",
            },
      ),
    ).filter(
      (a) => a.nonce === intent.nonce && a.account?.toLowerCase() === actor,
    );
    const action = logs[0],
      affected = action?.affected[0];
    if (
      logs.length !== 1 ||
      !action ||
      !affected?.nextStateHash ||
      !affected.stateChangeId ||
      !row.native_template_id
    )
      return {
        state: "pending",
        reason: "The decision is not uniquely visible on Dual yet; it is never sent again",
      };
    const receipt: ApprovalReceipt = {
      templateId: row.native_template_id,
      objectId: affected.id,
      actionId: action.id,
      nonce: intent.nonce,
      stateHash: affected.nextStateHash,
      stateChangeId: affected.stateChangeId,
      snapshot: intent.snapshot,
    };
    await proveApproval(context, row, intent.snapshot, receipt);
    await keepOnce(
      context.database,
      row,
      "receipt",
      JSON.stringify(receipt),
      context.now(),
    );
    const kept = await readSlot(context.database, row);
    return kept?.receipt && same(kept.receipt, receipt)
      ? { state: "confirmed", receipt }
      : { state: "pending", reason: "The decision could not be kept here" };
  } catch {
    return {
      state: "pending",
      reason: "Dual's readback of the decision is unavailable or does not match",
    };
  }
}

async function settle(
  context: TenantContext,
  slot: SlotKey,
): Promise<Settled> {
  let row = await readSlot(context.database, slot);
  if (!row) return { state: "pending", reason: "No approval setting" };
  let result = await reconcile(context, row);
  // Public action and history views can catch up at different times.
  for (const delay of context.settleDelaysMs.slice(0, 3)) {
    if (result.state === "confirmed") break;
    await context.sleep(delay);
    row = (await readSlot(context.database, slot)) ?? row;
    result = await reconcile(context, row);
  }
  return result;
}

/** Check now: reads back a decision already sent (every step's, for a route). Nothing is executed. */
export async function reconcileApproval(
  context: TenantContext,
  envelopeId: string,
): Promise<void> {
  const row = await readRow(context.database, envelopeId);
  if (row?.policy === TENANT_ROUTE_APPROVAL_POLICY) {
    for (const step of await readSteps(context.database, envelopeId)) {
      if (step.intent && !step.receipt) await settle(context, step);
    }
    return;
  }
  if (row?.intent && !row.receipt) await settle(context, row);
}

function decisionOf(input: { decision: unknown; confirm: unknown }): ApprovalDecision {
  const decision = input.decision;
  if (decision !== "approved" && decision !== "rejected")
    throw held("invalid_request", "Choose approve or reject.", 400);
  if (input.confirm !== true)
    throw held(
      "invalid_request",
      `Confirm that you ${decision === "approved" ? "approve" : "reject"} this exact recorded agreement.`,
      400,
    );
  return decision;
}

/** What a decision is called in a refusal: the agreement's own, or one step of its route. */
const subjectOf = (row: DecisionRow) =>
  row.step === null
    ? "This agreement"
    : `Step ${String(row.step)} of this agreement's approval route`;

const decidedError = (prior: DecisionRow) =>
  held(
    "conflict",
    `${subjectOf(prior)} was already ${prior.decision ?? "decided"}${prior.receipt ? "" : ", and Dual is still confirming it"}. That decision is final.`,
  );

/**
 * The owner approves or rejects the exact issued agreement, once. The same
 * choice pressed again only reads back a decision possibly already sent; the
 * other choice is refused once one is committed. An agreement naming another
 * approver is refused: the owner never decides it. On a route, the owner
 * decides only their own step, and only on their turn.
 */
export async function decideApproval(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  input: { decision: unknown; confirm: unknown },
): Promise<void> {
  const decision = decisionOf(input);
  const { database } = context;
  const envelope = await requireTenantEnvelope(
    database,
    presence.workspace.id,
    envelopeId,
  );
  const proved = await proveSender(context, presence);
  const agreement = await readOwnTenantAgreement(
    database,
    presence.workspace.id,
    envelopeId,
  );
  const row = await readRow(database, envelopeId);
  if (row?.policy === TENANT_MEMBER_APPROVAL_POLICY)
    throw held(
      "forbidden",
      "This agreement names another approver: only they can approve or reject it. Nothing was written.",
      403,
    );
  if (!agreement)
    throw held(
      row ? "not_ready" : "conflict",
      row
        ? "Record this agreement on Dual before approving or rejecting it."
        : "This agreement does not need approval.",
    );
  tenantRecordOf(agreement);
  if (
    agreement.organizationId !== proved.organizationId ||
    agreement.ownerAddress !== proved.address ||
    agreement.walletId !== proved.walletId
  )
    throw held(
      "mismatch",
      "Only the workspace owner who recorded this agreement can approve or reject it. Nothing was written.",
    );
  const approval = requiredApproval(agreement, row);
  if (!approval || !row)
    throw held("conflict", "This agreement does not need approval.");
  if (approval.policy === TENANT_MEMBER_APPROVAL_POLICY)
    throw held(
      "forbidden",
      "This agreement names another approver: only they can approve or reject it. Nothing was written.",
      403,
    );
  if (approval.policy === TENANT_ROUTE_APPROVAL_POLICY) {
    // The owner's identity was proved by Dual above, with their own session.
    await decideRouteStep(context, presence, {
      agreement,
      decider: { kind: "owner" },
      decision,
      envelope,
    });
    return;
  }
  await issueDecision(context, presence, {
    actor: agreement.ownerAddress,
    agreement,
    bind: (current) => bindingOf(database, agreement, approval, current),
    decision,
    envelope,
    row,
  });
}

/**
 * The agreement a member decides, recorded by the workspace's own issuer in
 * the workspace's own organization, or a refusal with nothing written.
 */
async function memberAgreement(
  database: DbExecutor,
  presence: ApproverPresence,
  envelopeId: string,
): Promise<TenantAgreement> {
  const agreement = await readOwnTenantAgreement(
    database,
    presence.workspace.id,
    envelopeId,
  );
  if (!agreement)
    throw held(
      "not_ready",
      "The owner has not recorded this agreement on Dual yet, so it cannot be approved or rejected. Nothing was written.",
    );
  tenantRecordOf(agreement);
  const { workspace } = presence;
  if (
    agreement.organizationId !== workspace.organizationId ||
    agreement.walletId !== workspace.walletId ||
    agreement.ownerAddress.toLowerCase() !== workspace.walletAddress?.toLowerCase()
  ) {
    throw held("mismatch", "The issued agreement belongs to a different organization or issuer. Nothing was decided.");
  }
  return agreement;
}

/**
 * The member a draft names approves or rejects the exact issued agreement,
 * once, with their own account: proved by Dual now (account, membership,
 * role and rights), its address kept for good before anything is written,
 * then minted with their own session exactly as the owner's would be. No
 * one else may: the owner, another member, or the same person with another
 * account or membership. On a route, a member decides only their own step,
 * and only on their turn.
 */
export async function decideNamedApproval(
  context: TenantContext,
  presence: ApproverPresence,
  envelopeId: string,
  input: { decision: unknown; confirm: unknown },
): Promise<void> {
  const decision = decisionOf(input);
  const { database } = context;
  const envelope = await requireTenantEnvelope(
    database,
    presence.workspace.id,
    envelopeId,
  );
  if ((await readRow(database, envelopeId))?.policy === TENANT_ROUTE_APPROVAL_POLICY) {
    await requireRouteMember(database, presence, envelopeId);
    await decideRouteStep(context, presence, {
      agreement: await memberAgreement(database, presence, envelopeId),
      decider: { kind: "member", presence },
      decision,
      envelope,
    });
    return;
  }
  const named = await requireNamedApprover(database, presence, envelopeId);
  const agreement = await memberAgreement(database, presence, envelopeId);

  const approval = requiredApproval(agreement, named);
  if (approval?.policy !== TENANT_MEMBER_APPROVAL_POLICY)
    throw held("forbidden", "This agreement does not name you to approve it.", 403);

  const proved = await proveApprover(context, presence, {
    issuerAddress: agreement.ownerAddress,
    memberId: approval.approverMemberId,
    walletId: approval.approverWalletId,
  });
  // Kept once, before any write on Dual; never another address after.
  await keepOnce(database, named, "approver_address", proved.address, context.now());
  const row = await readRow(database, envelopeId);
  if (!row || row.approver_address !== proved.address)
    throw held(
      "mismatch",
      "Your account's address is not the one kept for this agreement's approver. Nothing was decided; stop and investigate.",
    );
  await issueDecision(context, presence, {
    actor: proved.address,
    agreement,
    bind: (current) => bindingOf(database, agreement, approval, current),
    decision,
    envelope,
    row,
  });
}

/**
 * The named approver reading back their own decision: public reads only,
 * never a write, never anything for signing or sending. On a route, a
 * member reads back their own step's decision only.
 */
export async function checkNamedApproval(
  context: TenantContext,
  presence: ApproverPresence,
  envelopeId: string,
): Promise<void> {
  await requireTenantEnvelope(context.database, presence.workspace.id, envelopeId);
  if ((await readRow(context.database, envelopeId))?.policy === TENANT_ROUTE_APPROVAL_POLICY) {
    const own = await requireRouteMember(context.database, presence, envelopeId);
    if (own.intent && !own.receipt) await settle(context, own);
    return;
  }
  await requireNamedApprover(context.database, presence, envelopeId);
  await reconcileApproval(context, envelopeId);
}

/** This draft names this session's own wallet as its approver, or refuses. */
async function requireNamedApprover(
  database: DbExecutor,
  presence: ApproverPresence,
  envelopeId: string,
): Promise<ApprovalRow> {
  const row = await readRow(database, envelopeId);
  if (!row) throw held("conflict", "This agreement does not need approval.");
  if (
    row.policy !== TENANT_MEMBER_APPROVAL_POLICY ||
    !presence.session.row.walletId ||
    row.approver_wallet_id !== presence.session.row.walletId
  )
    throw held(
      "forbidden",
      "Only the member this agreement names can approve or reject it. Nothing was written.",
      403,
    );
  return row;
}

/** This route-v1 draft has a step for this session's own wallet, or refuses. */
async function requireRouteMember(
  database: DbExecutor,
  presence: ApproverPresence,
  envelopeId: string,
): Promise<StepRow> {
  const walletId = presence.session.row.walletId;
  const own = walletId
    ? (await readSteps(database, envelopeId)).find(
        (step) => step.kind === "member" && step.approver_wallet_id === walletId,
      )
    : undefined;
  if (!own)
    throw held(
      "forbidden",
      "Only the members on this agreement's approval route can approve or reject it. Nothing was written.",
      403,
    );
  return own;
}

/** Where a route stands: the step reviewing now, or how it ended. */
type RouteProgress =
  | { state: "approved" }
  | { state: "current" | "pending" | "rejected"; step: StepRow };

/**
 * Walks the steps in order: each approved and kept is passed; the first
 * that is not is where the route stands (undecided: reviewing now; decided
 * but not yet read back: pending; rejected and read back: ended). Steps
 * after it must still be undecided, or nothing is trusted.
 */
function routeProgress(steps: readonly StepRow[]): RouteProgress {
  for (const [index, step] of steps.entries()) {
    if (step.decision === "approved" && step.receipt) continue;
    if (steps.slice(index + 1).some((later) => later.decision !== null)) {
      throw held(
        "mismatch",
        "This agreement's approval route was decided out of order. Nothing is sent or decided; stop and investigate.",
      );
    }
    if (step.decision === null) return { state: "current", step };
    return { state: step.receipt ? "rejected" : "pending", step };
  }
  return { state: "approved" };
}

/**
 * Every step before `upTo`, in order: approved, kept, and read back from Dual
 * afresh, each bound to the step before it (the first to the issued record).
 * Returns their receipts and what the next step must name as its prior.
 * Throws, with nothing written, on anything else.
 */
async function proveRouteBefore(
  context: TenantContext,
  agreement: TenantAgreement,
  approval: TenantRouteApprovalSetting,
  steps: readonly StepRow[],
  upTo: number,
  /** What is held while a step cannot be read back. */
  nothing: "decided" | "sent",
): Promise<{ committed: Committed; prior: Prior; receipts: ApprovalReceipt[] }> {
  const committed = await committedOf(
    context.database,
    agreement,
    approval.templateSha256,
  );
  let prior: Prior = {
    actionId: committed.issued_action_id,
    hash: committed.issued_data_hash,
    kind: "issued",
    objectId: committed.agreement_object_id,
  };
  const receipts: ApprovalReceipt[] = [];

  for (const earlier of steps) {
    if (earlier.step >= upTo) break;
    if (earlier.decision !== "approved" || !earlier.receipt)
      throw held(
        "not_ready",
        `Step ${String(earlier.step)} of this agreement's approval route is not approved and confirmed on Dual. Nothing was ${nothing}.`,
      );
    try {
      await proveApproval(
        context,
        earlier,
        {
          ...routeStepBinding(committed, agreement, approval, earlier, prior),
          decision: "approved",
        },
        earlier.receipt,
      );
    } catch (error) {
      if (error instanceof TenantError) throw error;
      throw held(
        "not_ready",
        `Dual does not show step ${String(earlier.step)}'s approval of this agreement exactly right now. Nothing was ${nothing}. Check again in a moment.`,
      );
    }
    receipts.push(earlier.receipt);
    prior = {
      actionId: earlier.receipt.actionId,
      hash: earlier.receipt.stateHash,
      kind: "approval",
      objectId: earlier.receipt.objectId,
    };
  }

  return { committed, prior, receipts };
}

/**
 * One step of a route, decided by its own approver on their turn: the owner
 * (already proved by Dual with their own session) for the owner's step; for
 * a member's, the member signed in, proved by Dual now with their own
 * session and their address kept before anything is written. Every earlier
 * step is read back afresh first. Out of turn, by anyone else, or after the
 * route has ended, nothing is written.
 */
async function decideRouteStep(
  context: TenantContext,
  presence: SenderPresence,
  input: {
    agreement: TenantAgreement;
    decider: { kind: "owner" } | { kind: "member"; presence: ApproverPresence };
    decision: ApprovalDecision;
    envelope: TenantEnvelopeRow;
  },
): Promise<void> {
  const { database } = context;
  const { agreement, decider, decision, envelope } = input;
  const envelopeId = agreement.envelopeId;
  const row = await readRow(database, envelopeId);
  const steps = await readSteps(database, envelopeId);
  const approval = requiredApproval(agreement, row, steps);
  if (approval?.policy !== TENANT_ROUTE_APPROVAL_POLICY)
    throw held("mismatch", ROUTE_MISMATCH);
  const walletId =
    decider.kind === "member" ? decider.presence.session.row.walletId : null;
  const own = steps.find((step) =>
    decider.kind === "owner"
      ? step.kind === "owner"
      : step.kind === "member" && !!walletId && step.approver_wallet_id === walletId,
  );
  if (!own)
    throw held(
      "forbidden",
      decider.kind === "owner"
        ? "The workspace owner is not on this agreement's approval route: only its members can approve or reject it. Nothing was written."
        : "Only the members on this agreement's approval route can approve or reject it. Nothing was written.",
      403,
    );

  // Your own decision, already made: the same choice only reads it back.
  if (own.decision) {
    if (own.decision !== decision) throw decidedError(own);
    await settle(context, own);
    return;
  }

  const progress = routeProgress(steps);
  if (
    progress.state === "rejected" ||
    (progress.state === "pending" && progress.step.decision === "rejected")
  )
    throw held(
      "conflict",
      `This agreement was rejected at step ${String(progress.step.step)} of its approval route${progress.state === "pending" ? ", and Dual is still confirming it" : ""}. That decision is final; no later step is decided.`,
    );
  if (progress.state === "pending")
    throw held(
      "not_ready",
      `Step ${String(progress.step.step)} of this agreement's approval route is still being confirmed on Dual, so it is not your turn yet. Nothing was written.`,
    );
  if (progress.state !== "current" || progress.step.step !== own.step)
    throw held(
      "conflict",
      `It is not your turn yet: step ${progress.state === "current" ? String(progress.step.step) : "an earlier step"} of this agreement's approval route decides first. Nothing was written.`,
    );

  let slot: DecisionRow = own;
  let actor = agreement.ownerAddress;
  if (decider.kind === "member") {
    const proved = await proveApprover(context, decider.presence, {
      issuerAddress: agreement.ownerAddress,
      memberId: own.approver_member_id!,
      walletId: own.approver_wallet_id!,
    });
    // Kept once, before any write on Dual; never another address after.
    await keepOnce(database, own, "approver_address", proved.address, context.now());
    const kept = await readSlot(database, own);
    if (!kept || kept.approver_address !== proved.address)
      throw held(
        "mismatch",
        "Your account's address is not the one kept for this step's approver. Nothing was decided; stop and investigate.",
      );
    slot = kept;
    actor = proved.address;
  }

  await issueDecision(context, presence, {
    actor,
    agreement,
    // Read afresh: every step before this one proven on Dual, in order.
    bind: async (current) => {
      const fresh = await readSteps(database, envelopeId);
      const step = fresh.find((candidate) => candidate.step === current.step);
      if (!stepsFollow(approval.route, fresh) || !step) throw held("mismatch", ROUTE_MISMATCH);
      const { committed, prior } = await proveRouteBefore(
        context,
        agreement,
        approval,
        fresh,
        step.step,
        "decided",
      );
      return routeStepBinding(committed, agreement, approval, step, prior);
    },
    decision,
    envelope,
    row: slot,
  });
}

/** Commits a decision's intent where none was: whoever commits first decides. */
async function commitIntent(
  database: DbExecutor,
  slot: SlotKey,
  decision: ApprovalDecision,
  intent: ApprovalIntent,
  now: number,
): Promise<number> {
  try {
    const result = await database.query(
      `UPDATE ${tableOf(slot)} SET decision = $2, intent = $3, updated_at = $4
       WHERE envelope_id = $1 AND decision IS NULL${slot.step === null ? "" : " AND step = $5"}`,
      slot.step === null
        ? [slot.envelope_id, decision, JSON.stringify(intent), now]
        : [slot.envelope_id, decision, JSON.stringify(intent), now, slot.step],
    );
    return result.rowCount ?? 0;
  } catch (error) {
    // The database's own order holds a step until every earlier one is kept.
    if (
      slot.step !== null &&
      error instanceof Error &&
      error.message.includes("dual_tenant_approval_steps")
    )
      throw held(
        "conflict",
        "Every earlier step of this agreement's approval route must be approved and confirmed first. Nothing was decided.",
      );
    throw error;
  }
}

/**
 * The one native decision, with the decider's own session, after their
 * identity was proved: the same choice again only reads back, the other is
 * refused, and a new one is minted once, intent first.
 */
async function issueDecision(
  context: TenantContext,
  presence: SenderPresence,
  input: {
    /** The decider's proved account address. */
    actor: string;
    agreement: TenantAgreement;
    /** The decision's exact commitments, still pending: from frozen and confirmed facts only. */
    bind: (row: DecisionRow) => Promise<ApprovalSnapshot>;
    decision: ApprovalDecision;
    envelope: TenantEnvelopeRow;
    row: DecisionRow;
  },
): Promise<void> {
  const { database } = context;
  const { actor, agreement, decision, envelope } = input;
  context = await authorizedAgreementContext(context, agreement);
  let row = input.row;
  if (row.decision) {
    if (row.decision !== decision) throw decidedError(row);
    await settle(context, row);
    return;
  }
  if (envelope.status !== "draft")
    throw held("conflict", "This agreement was already sent.");

  // Exactly the issued PDF and agreement, as Dual shows them now.
  const facts = await readFacts(database, agreement.envelopeId);
  assertManifestUnchanged(agreement, facts);
  if (
    (await verifiedSourceSha256(context.storage(), facts)) !==
    agreement.sourceSha256
  )
    throw held(
      "mismatch",
      "The stored document is not the one recorded on Dual. Nothing was decided.",
    );
  const issued = await readIssuedNow(context, agreement);
  if (!issued.ok)
    throw held(
      "not_ready",
      `Dual does not show this agreement's issued record right now (${issued.problems.join("; ")}). Nothing was decided. Check again in a moment.`,
    );
  const pending = await input.bind(row);
  if (actorOf(pending) !== actor.toLowerCase())
    throw held("mismatch", "The decider is not the account this decision is for. Nothing was decided.");

  if (!row.native_template_id) {
    const lookup = () =>
      readNativeTemplateMatches(context, presence, row.native_template_name);
    let found = await lookup();
    if (!found.matches)
      throw held("dual_unavailable", `${found.detail}. Nothing was decided; try again.`, 503);
    if (found.matches.length === 0 && !row.template_dispatched) {
      const claimed = await keepOnce(
        database,
        row,
        "template_dispatched",
        true,
        context.now(),
      );
      if (claimed === 1)
        await withSession(
          context,
          presence,
          "createTemplate",
          {
            body: {
              name: row.native_template_name,
              actions: ACTIONS,
              factory: { max_supply: 1 },
              object: { custom: pending, metadata: templateMetadata(row) },
              public_access: { custom: Object.keys(pending) },
            },
          },
          { read: false },
        );
      found = await lookup();
      if (!found.matches)
        throw held("dual_unavailable", `${found.detail}. Nothing was decided; try again.`, 503);
    }
    const template = found.matches[0];
    if (
      found.matches.length !== 1 ||
      !template ||
      !templateMatches(template, row, pending, 0, true)
    )
      throw held(
        "not_ready",
        "Dual does not show this agreement's approval template exactly yet; it is never made twice. Check again in a moment.",
      );
    await keepOnce(database, row, "native_template_id", template.id, context.now());
    row = (await readSlot(database, row))!;
    if (row.native_template_id !== template.id)
      throw held("mismatch", "This agreement's approval template changed. Nothing was decided.");
  }

  const balance = await withSession(
    context,
    presence,
    "readBalance",
    { params: { organizationId: presence.workspace.organizationId } },
    { read: true },
  );
  if (balance.kind !== "ok" || parseBalanceAmount(balance.json) <= BigInt(0))
    throw held(
      "not_ready",
      workspaceNetwork(context.transport.bases) === "mainnet" ? "Your organization needs a positive Mainnet balance to record this approval decision." :
      "Your organization has no test DUAL to pay for the decision right now. Claim from the Sandbox faucet on the Funding page first. Nothing was decided.",
    );

  const snapshot: ApprovalSnapshot = { ...pending, decision };
  const credential = sessionCredential(presence);
  const prepared = await prepareExplicit(
    context,
    credential,
    {
      mint: {
        template_id: row.native_template_id,
        num: 1,
        data: { custom: snapshot },
      },
    },
    actor,
  );
  const intent: ApprovalIntent = { ...prepared, snapshot };
  // Committed before the one execute: whoever commits first decides.
  const committed = await commitIntent(
    database,
    row,
    decision,
    intent,
    context.now(),
  );
  if (committed !== 1) {
    const other = await readSlot(database, row);
    if (other?.decision && other.decision !== decision) throw decidedError(other);
    await settle(context, row);
    return;
  }
  const out = await callTenantDual(
    "executeAction",
    { credential, body: { action: prepared.action, nonce: prepared.nonce } },
    context.transport,
  );
  if (out.kind === "ok") {
    try {
      await keepOnce(
        database,
        row,
        "action_id",
        parseExecuted(out.json).actionId,
        context.now(),
      );
    } catch {
      /* the committed intent remains, and is read back by its nonce */
    }
  }
  await settle(context, row);
}

/**
 * Send's route: held until every step is approved, kept and read back from
 * Dual afresh, in order. Any rejection is final.
 */
async function requireRouteForSend(
  context: TenantContext,
  agreement: TenantAgreement,
  approval: TenantRouteApprovalSetting,
  steps: readonly StepRow[],
): Promise<ApprovalReceipt[]> {
  const progress = routeProgress(steps);
  if (progress.state === "approved") {
    return (
      await proveRouteBefore(
        context,
        agreement,
        approval,
        steps,
        steps.length + 1,
        "sent",
      )
    ).receipts;
  }
  const at = String(progress.step.step);
  if (progress.state === "rejected" || progress.step.decision === "rejected")
    throw held(
      "conflict",
      "This agreement was rejected, so it can never be sent. Start a new draft from the template instead.",
    );
  if (progress.state === "pending")
    throw held(
      "not_ready",
      `The approval at step ${at} of this agreement's approval route is still being confirmed on Dual. Check again in a moment. Nothing was sent.`,
    );
  throw held(
    "not_ready",
    progress.step.kind === "owner"
      ? `This agreement needs your approval at step ${at} of its approval route before it can be sent. Approve or reject it first. Nothing was sent.`
      : `This agreement needs the approval of its approver at step ${at} of its approval route before it can be sent. Nothing was sent.`,
  );
}

/**
 * Before any key, link or mail: the decision an approval agreement needs,
 * read back from Dual afresh. Null for every agreement that needs none. A
 * named approval is expected from its frozen approver and the address kept
 * for them, never from what a receipt says; a route, from every step in
 * order, each bound to the one before it.
 */
export async function requireApprovalForSend(
  context: TenantContext,
  agreement: TenantAgreement,
): Promise<ApprovalProof | null> {
  const row = await readRow(context.database, agreement.envelopeId);
  const steps =
    row?.policy === TENANT_ROUTE_APPROVAL_POLICY
      ? await readSteps(context.database, agreement.envelopeId)
      : undefined;
  const approval = requiredApproval(agreement, row, steps);
  if (!approval || !row) return null;
  if (approval.policy === TENANT_ROUTE_APPROVAL_POLICY) {
    return {
      route: await requireRouteForSend(context, agreement, approval, steps ?? []),
    };
  }
  const whose =
    approval.policy === TENANT_MEMBER_APPROVAL_POLICY
      ? "the named approver's"
      : "your";
  if (!row.decision)
    throw held(
      "not_ready",
      approval.policy === TENANT_MEMBER_APPROVAL_POLICY
        ? "This agreement needs its named approver's approval before it can be sent. Nothing was sent."
        : "This agreement needs your approval before it can be sent. Approve or reject it first. Nothing was sent.",
    );
  if (row.decision === "rejected")
    throw held(
      "conflict",
      "This agreement was rejected, so it can never be sent. Start a new draft from the template instead.",
    );
  if (!row.receipt)
    throw held(
      "not_ready",
      `${whose[0]!.toUpperCase()}${whose.slice(1)} approval is still being confirmed on Dual. Check again in a moment. Nothing was sent.`,
    );
  try {
    await proveApproval(
      context,
      row,
      {
        ...(await bindingOf(context.database, agreement, approval, row)),
        decision: "approved",
      },
      row.receipt,
    );
  } catch (error) {
    if (error instanceof TenantError) throw error;
    throw held(
      "not_ready",
      `Dual does not show ${whose} approval of this agreement exactly right now. Nothing was sent. Check again in a moment.`,
    );
  }
  return row.receipt;
}

/**
 * Inside the sending transaction: the approval just read back is still the
 * one kept for this agreement (every step of it, for a route), and still
 * required exactly as before.
 */
export async function assertApprovalUnchanged(
  tx: DbExecutor,
  agreement: TenantAgreement,
  proof: ApprovalProof | null,
): Promise<void> {
  const row = await readRow(tx, agreement.envelopeId, true);
  const steps =
    row?.policy === TENANT_ROUTE_APPROVAL_POLICY
      ? await readSteps(tx, agreement.envelopeId, true)
      : undefined;
  const approval = requiredApproval(agreement, row, steps);
  const unchanged =
    proof === null
      ? approval === null
      : "route" in proof
        ? approval?.policy === TENANT_ROUTE_APPROVAL_POLICY &&
          steps !== undefined &&
          steps.length === proof.route.length &&
          steps.every(
            (step, index) =>
              step.decision === "approved" &&
              !!step.receipt &&
              same(step.receipt, proof.route[index]),
          )
        : !!row &&
          approval !== null &&
          approval.policy !== TENANT_ROUTE_APPROVAL_POLICY &&
          row.decision === "approved" &&
          !!row.receipt &&
          same(row.receipt, proof);
  if (!unchanged)
    throw held(
      "conflict",
      "This agreement's approval changed while it was being sent. Nothing was sent.",
    );
}

/**
 * A route's view: every step in order, with where it stands, and whether
 * the person viewing decides (or reads back) the one reviewing now. Local
 * only; approved or rejected only from a kept receipt.
 */
type ApprovalAgreement = Pick<TenantAgreement, "manifest" | "manifestSha256">;

function routeApprovalView(
  row: ApprovalRow,
  steps: readonly StepRow[],
  agreement: ApprovalAgreement | null,
  recorded: boolean,
  viewer?: ApprovalViewer,
): TenantApprovalView {
  const decides = (step: StepRow) =>
    step.kind === "owner"
      ? viewer?.role === "owner"
      : viewer?.role === "member" &&
        viewer.walletId !== null &&
        viewer.walletId === step.approver_wallet_id;
  const stepView = (
    step: StepRow,
    state: TenantApprovalRouteStepView["state"],
  ): TenantApprovalRouteStepView => ({
    step: step.step,
    approver:
      step.kind === "owner"
        ? { kind: "owner" }
        : { kind: "member", label: step.approver_label ?? "" },
    state,
    objectId: step.receipt?.objectId ?? null,
    actionId: step.receipt?.actionId ?? step.action_id,
    yours: decides(step),
  });
  const unavailable = (): TenantApprovalView => ({
    state: "unavailable",
    objectId: null,
    actionId: null,
    approver: null,
    canDecide: false,
    canCheck: false,
    route: {
      current: null,
      steps: steps.map((step) => stepView(step, "unavailable")),
    },
  });

  let progress: RouteProgress;
  try {
    const kept = keptApprovalRouteOf(row.approval_route);
    if (!kept || !stepsFollow(approvalRouteIdentity(kept), steps)) return unavailable();
    if (agreement) requiredApproval(agreement, row, steps);
    progress = routeProgress(steps);
  } catch {
    return unavailable();
  }

  const ended =
    progress.state === "rejected" ||
    (progress.state === "pending" && progress.step.decision === "rejected");
  const stateOf = (step: StepRow): TenantApprovalRouteStepView["state"] => {
    if (step.receipt)
      return step.receipt.snapshot.decision === step.decision && step.decision
        ? step.decision
        : "unavailable";
    if (step.decision) return "pending";
    if (!recorded) return "waiting";
    if (progress.state === "current" && progress.step.step === step.step)
      return "awaiting-decision";
    return ended ? "closed" : "waiting";
  };
  const shownSteps = steps.map((step) => stepView(step, stateOf(step)));
  if (shownSteps.some((step) => step.state === "unavailable")) return unavailable();

  const state: NonNullable<TenantApprovalView>["state"] = !recorded
    ? "awaiting-issuance"
    : progress.state === "current"
      ? "awaiting-decision"
      : progress.state;
  const at = progress.state === "approved" ? null : progress.step;
  const reviewing = state === "awaiting-decision" || state === "pending";
  const last =
    progress.state === "approved"
      ? steps[steps.length - 1]
      : progress.state === "rejected"
        ? progress.step
        : null;

  return {
    state,
    objectId: last?.receipt?.objectId ?? null,
    actionId:
      last?.receipt?.actionId ??
      (progress.state === "pending" ? progress.step.action_id : null),
    approver:
      reviewing && at?.kind === "member" ? { label: at.approver_label ?? "" } : null,
    canDecide: state === "awaiting-decision" && !!at && decides(at),
    canCheck: state === "pending" && !!at && decides(at),
    route: { current: reviewing && at ? at.step : null, steps: shownSteps },
  };
}

/**
 * What the agreement page shows. Local only; approved/rejected only from a
 * proven receipt. Whether the viewer may decide comes from the policy and
 * the wallet their session was proved with.
 */
export async function tenantApprovalView(
  database: DbExecutor,
  envelopeId: string,
  agreement: TenantAgreement | null,
  viewer?: ApprovalViewer,
): Promise<TenantApprovalView> {
  const row = await readRow(database, envelopeId);
  const [steps, writes] = await Promise.all([
    row?.policy === TENANT_ROUTE_APPROVAL_POLICY ? readSteps(database, envelopeId) : [],
    agreement && row ? readTenantWrites(database, envelopeId) : [],
  ]);
  return approvalViewFrom(
    row,
    steps,
    agreement,
    latestWrite(writes, "issued")?.settled === "confirmed",
    viewer,
  );
}

/** Progress can reuse the issuance proof it read for an already scoped envelope. */
export async function tenantProgressApprovalView(
  database: DbExecutor,
  envelopeId: string,
  agreement: ApprovalAgreement | null,
  recorded: boolean,
  viewer: ApprovalViewer,
): Promise<TenantApprovalView> {
  const row = await readRow(database, envelopeId);
  const steps =
    row?.policy === TENANT_ROUTE_APPROVAL_POLICY
      ? await readSteps(database, envelopeId)
      : [];
  return approvalViewFrom(row, steps, agreement, recorded, viewer);
}

function approvalViewFrom(
  row: ApprovalRow | null,
  steps: readonly StepRow[],
  agreement: ApprovalAgreement | null,
  recorded: boolean,
  viewer?: ApprovalViewer,
): TenantApprovalView {
  if (row?.policy === TENANT_ROUTE_APPROVAL_POLICY)
    return routeApprovalView(row, steps, agreement, recorded, viewer);
  const named = row?.policy === TENANT_MEMBER_APPROVAL_POLICY;
  const approver =
    named && row?.approver_label ? { label: row.approver_label } : null;
  const isAssignedMember = named && viewer?.role === "member" &&
    viewer.walletId !== null && viewer.walletId === row?.approver_wallet_id;
  const shown = (
    state: NonNullable<TenantApprovalView>["state"],
    objectId: string | null = null,
    actionId: string | null = null,
  ): TenantApprovalView => ({
    state,
    objectId,
    actionId,
    approver,
    canDecide:
      state === "awaiting-decision" &&
      (named ? isAssignedMember : viewer?.role === "owner"),
    canCheck: state === "pending" && !!isAssignedMember,
  });
  try {
    if (agreement && !requiredApproval(agreement, row)) return null;
  } catch {
    return shown("unavailable");
  }
  if (!row) return null;
  if (!recorded) return shown("awaiting-issuance");
  if (!row.decision) return shown("awaiting-decision");
  if (!row.receipt) return shown("pending", null, row.action_id);
  return row.receipt.snapshot.decision === row.decision
    ? shown(row.decision, row.receipt.objectId, row.receipt.actionId)
    : shown("unavailable");
}
