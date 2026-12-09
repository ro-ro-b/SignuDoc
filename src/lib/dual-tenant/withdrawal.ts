import { authorizeMainnetOperation } from "./mainnet-authority.ts";
import { withdrawalFeeIntent } from "./mainnet-operations.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { receiptMetadata, newPublicReceiptName } from "../dual-workspace/public-receipt-name.ts";
import { proveCorrectionPrefix } from "./correction-prefix.ts";
import { createHash } from "node:crypto";
import { queryOne, withTransaction, type DbExecutor } from "../db/connection.ts";
import { isEnvelopeExpired } from "../envelope-deadline.ts";
import { lockEnvelopeAuditChain, recordAuditEvent } from "../services/audit.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  assertManifestUnchanged,
  readFacts,
  verifiedSourceSha256,
} from "./agreement.ts";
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
  type ActionLogRead,
  type TenantTemplateRead,
} from "./contract.ts";
import { requireTenantEnvelope, type TenantEnvelopeRow } from "./draft.ts";
import { prepareExplicit } from "./ledger.ts";
import { readNativeTemplateMatches } from "./native-template-lookup.ts";
import {
  describeRefusal,
  DUAL_REQUEST_ID_PATTERN,
  isPermanentRefusal,
  TenantError,
  tenantRecordOf,
  type TenantRecordShape,
  type TenantRefusal,
} from "./protocol.ts";
import { recheckStage } from "./record.ts";
import { isJournalStage } from "./snapshot.ts";
import {
  destroyAuthority,
  latestWrite,
  readOwnTenantAgreement,
  readTenantAgreement,
  readTenantWrites,
  type TenantAgreement,
  type TenantWrite,
} from "./store.ts";

// The owner's withdrawal of a sent agreement that has not completed
// (db/migrations/…_dual_tenant_withdrawal.sql). Minted once, with the
// owner's own session, on a one-supply private-mint template of its own;
// it commits the organization, the issuer, the agreement's object, its
// source and manifest digests and the last stage Dual confirmed for it
// (step, action and data hash), and no name, email, term or document.
//
// The intent is committed before the one execute, with the envelope's row
// held as a signature or a decline holds it, and only when no stage is
// still being sent and no invitation is being sent. From then on nothing
// signs, declines, claims a stage or leases an invitation (signing.ts,
// invitations.ts and the migration's triggers), and the outcome is only
// read back. Only a mint read back exactly, with the agreement's object
// still at the stage committed, voids the agreement, in one transaction
// with its receipt; its key is then cleared and revoked the usual way.
export const WITHDRAWAL_SCHEMA = "signudoc-withdrawal-v1";
const ACTIONS = [{ access: { type: "private" }, name: "mint" }];
const PENDING = "pending";
const hash = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const held = (code: TenantError["code"], message: string, status = 409) =>
  new TenantError(code, message, status);

export type WithdrawalSnapshot = {
  schema: typeof WITHDRAWAL_SCHEMA;
  business_ref: string;
  organization_id: string;
  owner_address: string;
  agreement_object_id: string;
  source_sha256: string;
  manifest_sha256: string;
  confirmed_step: string;
  confirmed_action_id: string;
  confirmed_data_hash: string;
  withdrawal: typeof PENDING | "withdrawn";
};
export type WithdrawalReceipt = {
  templateId: string;
  objectId: string;
  actionId: string;
  nonce: number;
  stateHash: string;
  stateChangeId: string;
  snapshot: WithdrawalSnapshot;
};
type WithdrawalIntent = {
  action: Record<string, unknown>;
  nonce: number;
  snapshot: WithdrawalSnapshot;
};
type WithdrawalRow = {
  correction_position: number | null;
  correction_signed_count: number;
  envelope_id: string;
  workspace_id: string;
  native_template_name: string;
  native_template_id: string | null;
  template_dispatched: boolean;
  state: "intent" | "not_applied" | "open" | "withdrawn";
  intent: WithdrawalIntent | null;
  action_id: string | null;
  receipt: WithdrawalReceipt | null;
};
type Confirmed = { step: string; actionId: string; dataHash: string };

export type TenantWithdrawalView = null | {
  /**
   * available: the owner may withdraw it. pending: committed, and Dual is
   * confirming it; nothing signs meanwhile. withdrawn: read back exactly.
   */
  state: "available" | "pending" | "withdrawn";
  objectId: string | null;
  actionId: string | null;
  /** Only the owner, and only while it is out for signature. */
  canWithdraw: boolean;
};

async function readRow(
  database: DbExecutor,
  envelopeId: string,
): Promise<WithdrawalRow | null> {
  return queryOne<WithdrawalRow>(
    database,
    `SELECT correction_position, correction_signed_count, envelope_id, workspace_id, native_template_name, native_template_id,
            template_dispatched, state, intent, action_id, receipt
     FROM dual_tenant_withdrawals WHERE envelope_id = $1`,
    [envelopeId],
  );
}

/** Whether a withdrawal holds this agreement: committed, or confirmed. */
export async function isTenantWithdrawalHeld(
  database: DbExecutor,
  envelopeId: string,
): Promise<boolean> {
  const row = await queryOne<{ held: boolean }>(
    database,
    `SELECT dual_tenant_withdrawal_held($1) AS held`,
    [envelopeId],
  );
  return row?.held === true;
}

/**
 * The last stage Dual confirmed, in the agreement's own order. Refuses while
 * a stage has been sent and is not settled: what Dual shows is not known.
 */
function lastConfirmed(
  writes: readonly TenantWrite[],
  record: TenantRecordShape,
): Confirmed {
  if (
    writes.some(
      (write) =>
        isJournalStage(write.step) &&
        write.settled === null &&
        write.dispatch !== "none" &&
        write.dispatch !== "rejected",
    )
  ) {
    throw held(
      "not_ready",
      "A signature is still being recorded on Dual. Press Check now, then withdraw. Nothing was withdrawn.",
    );
  }
  // Stages are confirmed in the agreement's order: one after a gap is not.
  let last: TenantWrite | null = null;
  let gap = false;
  for (const stage of record.stages) {
    const write = latestWrite(writes, stage);
    if (write?.settled !== "confirmed") {
      gap = true;
    } else if (gap) {
      last = null;
      break;
    } else {
      last = write;
    }
  }
  if (!last?.resultId || !last.dataHash) {
    throw held(
      "mismatch",
      "This agreement's stages on Dual are not the ones this app recorded. Nothing was withdrawn; stop and investigate.",
    );
  }
  return { step: last.step, actionId: last.resultId, dataHash: last.dataHash };
}

function snapshotOf(
  agreement: TenantAgreement,
  confirmed: Confirmed,
  withdrawal: WithdrawalSnapshot["withdrawal"],
): WithdrawalSnapshot {
  return {
    schema: WITHDRAWAL_SCHEMA,
    business_ref: agreement.businessRef,
    organization_id: agreement.organizationId,
    owner_address: agreement.ownerAddress.toLowerCase(),
    agreement_object_id: agreement.objectId ?? "",
    source_sha256: agreement.sourceSha256,
    manifest_sha256: agreement.manifestSha256,
    confirmed_step: confirmed.step,
    confirmed_action_id: confirmed.actionId,
    confirmed_data_hash: confirmed.dataHash,
    withdrawal,
  };
}

/** The template's own: the agreement, and every event value still pending. */
const pendingOf = (snapshot: WithdrawalSnapshot): WithdrawalSnapshot => ({
  ...snapshot,
  confirmed_step: PENDING,
  confirmed_action_id: PENDING,
  confirmed_data_hash: PENDING,
  withdrawal: PENDING,
});

const templateMetadata = (row: WithdrawalRow) => receiptMetadata(row.native_template_name, {
  category: "signudoc-withdrawal",
  name: row.native_template_name,
  description: "Owner's withdrawal of one sent agreement",
});

function templateMatches(
  t: TenantTemplateRead,
  row: WithdrawalRow,
  pending: WithdrawalSnapshot,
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
      (t.owner?.toLowerCase() === pending.owner_address &&
        same([...(t.publicCustom ?? [])].sort(), Object.keys(pending).sort())))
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
  if (out.kind !== "ok") throw new Error("Native withdrawal read unavailable");
  return out.json;
}

/**
 * The agreement exactly where the snapshot leaves it: the stage it commits is
 * the one confirmed here (action and data hash), read back afresh exactly as
 * it was confirmed (recheckStage: the object, its issuer and state, the
 * template, the whole history and the receipt), and still Dual's latest
 * change to that very object, at that state. Never sends.
 */
async function agreementStands(
  context: TenantContext,
  agreement: TenantAgreement,
  snapshot: WithdrawalSnapshot,
): Promise<boolean> {
  const step = snapshot.confirmed_step;
  if (!isJournalStage(step)) return false;
  const write = latestWrite(await readTenantWrites(context.database, agreement.envelopeId), step);
  const stateHash = write?.facts?.next_state_hash;
  if (
    !agreement.objectId ||
    agreement.objectId !== snapshot.agreement_object_id ||
    agreement.organizationId !== snapshot.organization_id ||
    agreement.ownerAddress.toLowerCase() !== snapshot.owner_address ||
    write?.settled !== "confirmed" ||
    write.resultId !== snapshot.confirmed_action_id ||
    write.dataHash !== snapshot.confirmed_data_hash ||
    typeof stateHash !== "string" ||
    !stateHash ||
    !(await recheckStage(context, agreement, step)).ok
  )
    return false;
  const history = parseObjectHistory(
    await read(
      context,
      "publicObjectHistory",
      { objectId: agreement.objectId },
      { limit: "1" },
    ),
  );
  const latest = history.changes[0];
  return (
    history.changes.length === 1 &&
    latest?.actionId === snapshot.confirmed_action_id &&
    latest.objectId === agreement.objectId &&
    latest.nextStateHash === stateHash
  );
}

/**
 * Fresh public reads only: the withdrawal's object, its template, the one
 * mint and its whole history are exactly the withdrawal expected, held and
 * signed by the owner, and the agreement still stands at the stage it
 * commits. Throws on anything else.
 */
async function proveWithdrawal(
  context: TenantContext,
  agreement: TenantAgreement,
  row: WithdrawalRow,
  expected: WithdrawalSnapshot,
  receipt: WithdrawalReceipt,
): Promise<void> {
  const owner = expected.owner_address;
  const [o, t, a, h] = await Promise.all([
    read(context, "publicObject", { objectId: receipt.objectId }),
    read(context, "publicTemplate", { templateId: receipt.templateId }),
    read(context, "publicActionLogs", undefined, {
      id: receipt.actionId,
      limit: "1",
    }),
    read(context, "publicObjectHistory", { objectId: receipt.objectId }, { limit: "2" }),
  ]);
  const object = parsePublicObject(o),
    template = parsePublicTemplate(t),
    actions = parseActionLogs(a),
    history = parseObjectHistory(h),
    action = actions[0],
    affected = action?.affected[0],
    mint = history.changes[0];
  if (
    expected.withdrawal !== "withdrawn" ||
    !same(receipt.snapshot, expected) ||
    row.native_template_id !== receipt.templateId ||
    object.id !== receipt.objectId ||
    object.templateId !== receipt.templateId ||
    object.owner.toLowerCase() !== owner ||
    object.nonce !== 1 ||
    object.stateHash !== receipt.stateHash ||
    !same(object.custom, expected) ||
    template.id !== receipt.templateId ||
    !templateMatches(template, row, pendingOf(expected), 1) ||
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
    mint.nextStateHash !== receipt.stateHash ||
    !(await agreementStands(context, agreement, expected))
  )
    throw new Error("Native withdrawal exact readback mismatch");
}

/**
 * The receipt proven, kept and the agreement voided, in one transaction,
 * with the envelope's row held first as everything else that ends it does.
 * Only the very intent read (its number, action and snapshot) is kept, and
 * only while the stage it commits is still the last one confirmed here.
 * Its guests' links are cleared; signatures already taken stay as they are.
 */
async function finalize(
  context: TenantContext,
  agreement: TenantAgreement,
  row: WithdrawalRow,
  receipt: WithdrawalReceipt,
): Promise<boolean> {
  const envelopeId = row.envelope_id;
  const { snapshot } = receipt;
  return withTransaction(async (tx) => {
    const envelope = await queryOne<{ status: string }>(
      tx,
      `SELECT status FROM envelopes WHERE id = $1 FOR NO KEY UPDATE`,
      [envelopeId],
    );
    await tx.query(`SELECT dual_tenant_withdrawal_lock($1)`, [envelopeId]);
    if (envelope?.status !== "sent") return false;
    const current = lastConfirmed(await readTenantWrites(tx, envelopeId), tenantRecordOf(agreement));
    if (
      current.step !== snapshot.confirmed_step ||
      current.actionId !== snapshot.confirmed_action_id ||
      current.dataHash !== snapshot.confirmed_data_hash
    )
      return false;
    const now = context.now();
    const kept = await tx.query(
      `UPDATE dual_tenant_withdrawals
       SET state = 'withdrawn', receipt = $2,
           action_id = COALESCE(action_id, $3), updated_at = $4
       WHERE envelope_id = $1 AND state = 'intent' AND intent = $5::jsonb
         AND (action_id IS NULL OR action_id = $3)`,
      [envelopeId, JSON.stringify(receipt), receipt.actionId, now, JSON.stringify(row.intent)],
    );
    if (kept.rowCount !== 1) return false;
    const at = Math.floor(now / 1000);
    await tx.query(
      `UPDATE envelopes SET status = 'voided', voided_at = $2, updated_at = $2
       WHERE id = $1 AND status = 'sent'`,
      [envelopeId, at],
    );
    await tx.query(
      `UPDATE signers
       SET signing_token_hash = NULL, signing_token_expires_at = NULL, updated_at = $2
       WHERE envelope_id = $1 AND status = 'notified'`,
      [envelopeId, at],
    );
    await lockEnvelopeAuditChain(envelopeId, tx);
    await recordAuditEvent(
      {
        actorEmail: null,
        actorType: "sender",
        createdAt: at,
        envelopeId,
        event: "voided",
        metadata: {
          dualWithdrawal: {
            action_id: receipt.actionId,
            object_id: receipt.objectId,
            template_id: receipt.templateId,
          },
        },
      },
      tx,
    );
    return true;
  }, context.database);
}

type Settled =
  | { state: "withdrawn" }
  | { state: "not_applied" }
  | { state: "pending"; reason: string };

const CHANGED: Settled = {
  state: "pending",
  reason: "The withdrawal changed while it was read back",
};

/**
 * Lifts exactly the intent read, and only while it has no action of its own:
 * never a successor, nor one Dual acknowledged.
 */
async function liftIntent(
  database: DbExecutor,
  envelopeId: string,
  intent: WithdrawalIntent,
  now: number,
): Promise<boolean> {
  const lifted = await database.query(
    `UPDATE dual_tenant_withdrawals SET state = 'not_applied', updated_at = $3
     WHERE envelope_id = $1 AND state = 'intent' AND action_id IS NULL
       AND intent = $2::jsonb`,
    [envelopeId, JSON.stringify(intent), now],
  );
  return lifted.rowCount === 1;
}

/**
 * Affirmative, complete evidence that the action Dual completed at the
 * intent's number is another one, so ours can never apply: a named action
 * that is not a mint, or a mint on a well-formed template that is not ours.
 * Anything omitted or malformed proves nothing.
 */
function settledAsAnother(action: ActionLogRead, templateId: string | null): boolean {
  if (action.status !== "completed" || !action.name || !/^[a-z][a-z0-9_]*$/i.test(action.name))
    return false;
  if (action.name !== "mint") return true;
  const other = action.params.templateId;
  return (
    templateId !== null &&
    typeof other === "string" &&
    /^[0-9a-f]{24}$/.test(other) &&
    other !== templateId
  );
}

/**
 * Read-only: finds the committed intent's one action by the owner's account
 * at its number. Our mint, proven exactly, is kept and voids the agreement;
 * another action, proven complete, settled at that number means it can never
 * apply. Never executes anything. Every change compares the exact intent read.
 */
async function reconcile(
  context: TenantContext,
  row: WithdrawalRow,
): Promise<Settled> {
  const intent = row.intent;
  if (row.state === "withdrawn") return { state: "withdrawn" };
  if (row.state !== "intent" || !intent) return { state: "not_applied" };
  try {
    const actor = intent.snapshot.owner_address;
    const logs = parseActionLogs(
      await read(
        context,
        "publicActionLogs",
        undefined,
        row.action_id
          ? { id: row.action_id, limit: "1" }
          : { account: actor, limit: "25", order: "desc" },
      ),
    ).filter(
      (a) => a.nonce === intent.nonce && a.account?.toLowerCase() === actor,
    );
    const action = logs[0],
      affected = action?.affected[0];
    if (
      !row.action_id &&
      logs.length === 1 &&
      action &&
      settledAsAnother(action, row.native_template_id)
    )
      return (await liftIntent(context.database, row.envelope_id, intent, context.now()))
        ? { state: "not_applied" }
        : CHANGED;
    const agreement = await readTenantAgreement(context.database, row.envelope_id);
    if (
      logs.length !== 1 ||
      !action ||
      !affected?.nextStateHash ||
      !affected.stateChangeId ||
      !row.native_template_id ||
      !agreement
    )
      return {
        state: "pending",
        reason: "The withdrawal is not uniquely visible on Dual yet; it is never sent again",
      };
    const receipt: WithdrawalReceipt = {
      templateId: row.native_template_id,
      objectId: affected.id,
      actionId: action.id,
      nonce: intent.nonce,
      stateHash: affected.nextStateHash,
      stateChangeId: affected.stateChangeId,
      snapshot: intent.snapshot,
    };
    await proveWithdrawal(context, agreement, row, intent.snapshot, receipt);
    return (await finalize(context, agreement, row, receipt))
      ? { state: "withdrawn" }
      : { state: "pending", reason: "The withdrawal could not be kept here" };
  } catch {
    return {
      state: "pending",
      reason: "Dual's readback of the withdrawal is unavailable or does not match",
    };
  }
}

/**
 * Reads back the intent committed now (or, given, only that one), a few
 * times. Each retry reads the row afresh and stops if it is no longer that
 * very intent: a successor is never read back, cleared or kept on its behalf.
 */
async function settle(
  context: TenantContext,
  envelopeId: string,
  expected?: WithdrawalIntent,
): Promise<Settled> {
  const first = await readRow(context.database, envelopeId);
  if (!first) return { state: "not_applied" };
  if (expected && !same(first.intent, expected)) return CHANGED;
  let result = await reconcile(context, first);
  // Public action and history views can catch up at different times.
  for (const delay of context.settleDelaysMs.slice(0, 3)) {
    if (result.state !== "pending") break;
    await context.sleep(delay);
    const row = await readRow(context.database, envelopeId);
    if (!row || !same(row.intent, first.intent)) return CHANGED;
    result = await reconcile(context, row);
  }
  return result;
}

/**
 * For the worker, before anything is recorded, released or sent: true while
 * a withdrawal holds the agreement, after reading a committed one back once
 * (which voids the agreement, and clears its key, once proven). Decided from
 * the row as it stands afterwards, never from the readback alone.
 */
export async function holdForWithdrawal(
  context: TenantContext,
  envelopeId: string,
): Promise<boolean> {
  const row = await readRow(context.database, envelopeId);
  if (!row || row.state === "open" || row.state === "not_applied") return Boolean(row?.correction_position);
  if (row.state === "intent") await settle(context, envelopeId);
  const after = await readRow(context.database, envelopeId);
  if (after?.state === "withdrawn")
    await destroyAuthority(context.database, envelopeId, context.now());
  return Boolean(after?.correction_position) || after?.state === "intent" || after?.state === "withdrawn";
}

function refuseUnlessOut(
  envelope: Pick<TenantEnvelopeRow, "expiresAt" | "status">,
  now: number,
): void {
  const ended: Partial<Record<TenantEnvelopeRow["status"], string>> = {
    completed: "This agreement is already completed, so it can no longer be withdrawn.",
    declined: "A guest declined this agreement, so it has already ended.",
    draft: "This agreement was never sent. Delete the draft instead.",
    voided: "This agreement has already ended.",
  };
  const problem = ended[envelope.status];
  if (problem) throw held("conflict", `${problem} Nothing was withdrawn.`);
  if (isEnvelopeExpired(envelope, Math.floor(now / 1000)))
    throw held("conflict", "This agreement's deadline has passed, so it has already ended. Nothing was withdrawn.");
}

/**
 * The owner withdraws a sent agreement that has not completed, once. Pressed
 * again, it only reads back a withdrawal possibly already sent. Proved
 * afresh first: only the workspace owner who recorded it.
 */
export async function withdrawAgreement(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  input: { confirm: unknown },
): Promise<void> {
  if (input.confirm !== true)
    throw held(
      "invalid_request",
      "Confirm that you withdraw this agreement for good: its guests can no longer sign it.",
      400,
    );
  const { database } = context;
  const envelope = await requireTenantEnvelope(database, presence.workspace.id, envelopeId);
  const agreement = await readOwnTenantAgreement(database, presence.workspace.id, envelopeId);
  if (!agreement || !agreement.objectId)
    throw held("conflict", "This agreement is not recorded on Dual. Nothing was withdrawn.");
  const record = tenantRecordOf(agreement);
  context = await authorizeMainnetOperation(context, agreement, "withdrawal", await withdrawalFeeIntent(database, agreement));
  let row = await readRow(database, envelopeId);
  if (row?.state === "intent" || row?.state === "withdrawn") {
    await settle(context, envelopeId);
    return;
  }
  // An authorized correction closed signing before the deadline. Its owner
  // may finish that withdrawal after the deadline, with signing still closed.
  const alreadyHeld = Boolean(row?.correction_position);
  refuseUnlessOut({ ...envelope, expiresAt: alreadyHeld ? null : envelope.expiresAt }, context.now());

  const proved = await proveSender(context, presence);
  if (
    agreement.organizationId !== proved.organizationId ||
    agreement.ownerAddress !== proved.address ||
    agreement.walletId !== proved.walletId
  )
    throw held(
      "mismatch",
      "Only the workspace owner who recorded this agreement can withdraw it. Nothing was withdrawn.",
    );

  // Exactly the document recorded, and the stage Dual shows for it now.
  const facts = await readFacts(database, envelopeId);
  assertManifestUnchanged(agreement, facts);
  if ((await verifiedSourceSha256(context.storage(), facts)) !== agreement.sourceSha256)
    throw held("mismatch", "The stored document is not the one recorded on Dual. Nothing was withdrawn.");
  const confirmed = lastConfirmed(await readTenantWrites(database, envelopeId), record);
  const snapshot = snapshotOf(agreement, confirmed, "withdrawn");
  let stands = false;
  try {
    stands = await agreementStands(context, agreement, snapshot);
  } catch {
    stands = false;
  }
  if (!stands)
    throw held(
      "not_ready",
      "Dual does not show this agreement at its last confirmed stage right now. Press Check now, then withdraw. Nothing was withdrawn.",
    );

  await database.query(
    `INSERT INTO dual_tenant_withdrawals
       (envelope_id, workspace_id, native_template_name, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4)
     ON CONFLICT (envelope_id) DO NOTHING`,
    [
      envelopeId,
      presence.workspace.id,
      newPublicReceiptName(),
      context.now(),
    ],
  );
  row = await readRow(database, envelopeId);
  if (!row || row.workspace_id !== presence.workspace.id)
    throw held("mismatch", "This agreement's withdrawal belongs elsewhere. Nothing was withdrawn.");
  const pending = pendingOf(snapshot);

  if (!row.native_template_id) {
    const name = row.native_template_name;
    const lookup = async () => {
      const found = await readNativeTemplateMatches(context, presence, name);
      if (!found.matches)
        throw held("dual_unavailable", `${found.detail}. Nothing was withdrawn; try again.`, 503);
      return found.matches;
    };
    let matches = await lookup();
    if (matches.length === 0 && !row.template_dispatched) {
      const claimed = await database.query(
        `UPDATE dual_tenant_withdrawals SET template_dispatched = true, updated_at = $2
         WHERE envelope_id = $1 AND template_dispatched = false AND native_template_id IS NULL
           AND state IN ('open', 'not_applied')`,
        [envelopeId, context.now()],
      );
      if (claimed.rowCount === 1)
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
      matches = await lookup();
    }
    // Another request can be between the durable dispatch claim and template
    // creation. Poll only the exact name. An empty result never permits a resend.
    for (const delay of context.settleDelaysMs.slice(0, 3)) {
      if (matches.length) break;
      await context.sleep(delay);
      matches = await lookup();
    }
    const current = await readRow(database, envelopeId);
    if (!current || current.workspace_id !== presence.workspace.id || current.native_template_name !== name)
      throw held("mismatch", "This agreement's withdrawal template changed. Nothing was withdrawn.");
    const template = matches[0];
    if (current.native_template_id && template && template.id !== current.native_template_id)
      throw held("mismatch", "This agreement's withdrawal template changed. Nothing was withdrawn.");
    if (current.state === "intent" || current.state === "withdrawn") {
      // Its recorded mint may already have consumed the template's supply.
      await settle(context, envelopeId, current.intent ?? undefined);
      return;
    }
    if (!template && current.template_dispatched && current.correction_position !== null)
      return; // The saved correction stays pending and holds the old invitation.
    if (matches.length !== 1 || !template || !templateMatches(template, current, pending, 0, true))
      throw held(
        "not_ready",
        "Dual does not show this agreement's withdrawal template exactly yet; it is never made twice. Check again in a moment.",
      );
    await database.query(
      `UPDATE dual_tenant_withdrawals SET native_template_id = $2, updated_at = $3
       WHERE envelope_id = $1 AND native_template_id IS NULL`,
      [envelopeId, template.id, context.now()],
    );
    row = (await readRow(database, envelopeId))!;
    if (row.native_template_id !== template.id)
      throw held("mismatch", "This agreement's withdrawal template changed. Nothing was withdrawn.");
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
      workspaceNetwork(context.transport.bases) === "mainnet" ? "Your organization needs a positive Mainnet balance to record this withdrawal." :
      "Your organization has no test DUAL to pay for the withdrawal right now. Claim from the Sandbox faucet on the Funding page first. Nothing was withdrawn.",
    );

  const credential = sessionCredential(presence);
  const prepared = await prepareExplicit(
    context,
    credential,
    { mint: { template_id: row.native_template_id, num: 1, data: { custom: snapshot } } },
    agreement.ownerAddress,
  );
  const intent: WithdrawalIntent = { ...prepared, snapshot };

  // Committed before the one execute, with the envelope's row held first as
  // a signature or a decline holds it: whichever commits first wins.
  const decision = await withTransaction(async (tx) => {
    const locked = await queryOne<Pick<TenantEnvelopeRow, "expiresAt" | "status">>(
      tx,
      `SELECT status, expires_at AS "expiresAt" FROM envelopes
       WHERE id = $1 FOR NO KEY UPDATE`,
      [envelopeId],
    );
    await tx.query(`SELECT dual_tenant_withdrawal_lock($1)`, [envelopeId]);
    // The time is read holding the row, not before waiting for it.
    const now = context.now();
    if (!locked) throw held("not_found", "No such agreement.", 404);
    const winner = await readRow(tx, envelopeId);
    if (winner?.state === "intent" || winner?.state === "withdrawn")
      return { dispatch: false, observed: winner.intent };
    refuseUnlessOut(
      { status: locked.status, expiresAt: alreadyHeld || locked.expiresAt === null ? null : Number(locked.expiresAt) },
      now,
    );
    const current = lastConfirmed(await readTenantWrites(tx, envelopeId), record);
    if (!same(current, confirmed))
      throw held("not_ready", "A guest's signature was just recorded on Dual. Review the agreement and withdraw again. Nothing was withdrawn.");
    // Any lease, however old: its run may still be handing it to the mail
    // provider (invitations.ts holds the lease's row while it does), and only
    // its own outcome, or the worker marking it stale, settles it.
    const leased = await queryOne<{ leased: boolean }>(
      tx,
      `SELECT true AS leased FROM dual_tenant_invitations
       WHERE envelope_id = $1 AND state = 'leased' LIMIT 1`,
      [envelopeId],
    );
    if (leased)
      throw held("not_ready", "An invitation is being sent right now. Try again in a moment. Nothing was withdrawn.");
    const updated = await tx.query(
      `UPDATE dual_tenant_withdrawals
       SET state = 'intent', intent = $2, action_id = NULL, updated_at = $3
       WHERE envelope_id = $1 AND state IN ('open', 'not_applied')`,
      [envelopeId, JSON.stringify(intent), now],
    );
    return { dispatch: updated.rowCount === 1, observed: null };
  }, database);
  if (!decision.dispatch) {
    await settle(context, envelopeId, decision.observed ?? undefined);
    return;
  }

  const out = await callTenantDual(
    "executeAction",
    { credential, body: { action: prepared.action, nonce: prepared.nonce } },
    context.transport,
  );
  if (out.kind === "ok") {
    try {
      await database.query(
        `UPDATE dual_tenant_withdrawals SET action_id = $2, updated_at = $3
         WHERE envelope_id = $1 AND state = 'intent' AND action_id IS NULL
           AND intent = $4::jsonb`,
        [envelopeId, parseExecuted(out.json).actionId, context.now(), JSON.stringify(intent)],
      );
    } catch {
      /* the committed intent remains, and is read back by its number */
    }
  } else if (out.kind !== "uncertain") {
    // A definite no (as record.ts dispatchStage takes it): nothing was taken,
    // and its explicit number would refuse a repeat anyway. Only this very
    // intent is lifted; a lost or unreadable answer stays committed and is
    // settled by reading.
    const refusal: TenantRefusal = {
      code: out.code,
      reason: out.reason ?? "unstated",
      requestId:
        out.requestId && DUAL_REQUEST_ID_PATTERN.test(out.requestId) ? out.requestId : null,
      status: out.status,
    };
    const permanent = isPermanentRefusal(refusal, "session");
    await liftIntent(database, envelopeId, intent, context.now());
    throw held(
      permanent ? "dual_refused" : "dual_unavailable",
      `Dual refused the withdrawal, and nothing was withdrawn. ${describeRefusal(refusal, "session")}. ${permanent ? "It is not sent again by itself; this needs investigating." : "Try again in a moment."}`,
      refusal.status === 429 ? 429 : permanent ? 409 : 503,
    );
  }
  await settle(context, envelopeId, intent);
}

/**
 * What the agreement page shows. Local only; withdrawn only from a receipt
 * proven and kept with the agreement voided.
 */
export async function tenantWithdrawalView(
  database: DbExecutor,
  envelope: Pick<TenantEnvelopeRow, "expiresAt" | "id" | "status">,
  agreement: TenantAgreement | null,
  now: number,
  viewer?: { role: "member" | "owner" },
): Promise<TenantWithdrawalView> {
  const row = agreement ? await readRow(database, envelope.id) : null;
  if (row?.state === "withdrawn" && row.receipt && envelope.status === "voided")
    return {
      state: "withdrawn",
      objectId: row.receipt.objectId,
      actionId: row.receipt.actionId,
      canWithdraw: false,
    };
  if (row?.state === "intent" || row?.correction_position)
    return { state: "pending", objectId: null, actionId: row.action_id, canWithdraw: false };
  if (
    !agreement?.objectId ||
    envelope.status !== "sent" ||
    isEnvelopeExpired(envelope, Math.floor(now / 1000))
  )
    return null;
  return {
    state: "available",
    objectId: null,
    actionId: null,
    canWithdraw: viewer?.role === "owner",
  };
}

/** Fresh proof for exporting a withdrawn agreement's audit trail. */
export async function readVerifiedWithdrawal(context: TenantContext, agreement: TenantAgreement) {
  const row = await readRow(context.database, agreement.envelopeId);
  const receipt = row?.receipt;
  if (!row || row.state !== "withdrawn" || !receipt) return null;
  const confirmed = lastConfirmed(
    await readTenantWrites(context.database, agreement.envelopeId),
    tenantRecordOf(agreement),
  );
  const snapshot = snapshotOf(agreement, confirmed, "withdrawn");
  if (!(await agreementStands(context, agreement, snapshot))) return null;
  await proveWithdrawal(context, agreement, row, snapshot, receipt);
  return receipt;
}

/** Re-read the exact native issue and withdrawal before making or issuing a replacement. */
export async function provedCorrection(
  context: TenantContext,
  original: TenantAgreement,
) {
  const row = await readRow(context.database, original.envelopeId);
  const receipt = row?.receipt;
  if (
    !row?.correction_position ||
    row.state !== "withdrawn" ||
    !receipt ||
    !original.objectId
  )
    throw held(
      "not_ready",
      "Dual has not confirmed the original agreement's correction withdrawal yet.",
    );
  const confirmed = lastConfirmed(
    await readTenantWrites(context.database, original.envelopeId),
    tenantRecordOf(original),
  );
  const prefix = await proveCorrectionPrefix(
    context,
    original,
    row.correction_signed_count,
  );
  if (confirmed.actionId !== prefix.at(-1)?.actionId)
    throw held("mismatch", "The withdrawn signature prefix changed.");
  const expected = snapshotOf(original, confirmed, "withdrawn");
  try {
    await proveWithdrawal(context, original, row, expected, receipt);
  } catch {
    throw held(
      "mismatch",
      "Dual cannot confirm the exact original issue and withdrawal. The correction is held.",
    );
  }
  const pointer = [
    row.correction_signed_count ? "v2" : "v1",
    original.objectId,
    prefix[0]!.actionId,
    receipt.objectId,
    receipt.actionId,
  ].join(":");
  const priorVersion = row.correction_signed_count
    ? {
        businessRef: original.businessRef,
        manifestSha256: original.manifestSha256,
        correction: pointer,
        signatures: prefix
          .slice(1)
          .map((e) => ({ actionId: e.actionId, evidenceSha256: e.evidence })),
      }
    : undefined;
  return { pointer, prefix, priorVersion, receipt };
}
