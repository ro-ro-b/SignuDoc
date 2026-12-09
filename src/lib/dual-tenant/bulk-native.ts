import { createHash } from "node:crypto";
import { receiptMetadata } from "../dual-workspace/public-receipt-name.ts";
import type { DbExecutor } from "../db/connection.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  sessionCredential,
  type SenderPresence,
  withSession,
} from "./authority.ts";
import { callTenantDual } from "./client.ts";
import type { TenantContext } from "./context.ts";
import {
  parseActionLogs,
  parseExecuted,
  parseObjectHistory,
  parsePublicObject,
  parsePublicTemplate,
  type TenantTemplateRead,
} from "./contract.ts";
import { prepareExplicit } from "./ledger.ts";
import { readNativeTemplateMatches } from "./native-template-lookup.ts";

// Internal batch ledger adapter. Caller holds the batch's session advisory lock.
// Every mutating request has a committed intent. Pending outcomes only read;
// no template creation, mint or update is retried after an uncertain outcome.
export const BULK_SCHEMA = "signudoc-bulk-send-v1";
export const bulkHash = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const ACTIONS = [
  { access: { type: "private" }, name: "mint" },
  { name: "update" },
];
export type BulkSnapshot = {
  schema: typeof BULK_SCHEMA;
  batch_ref: string;
  organization_id: string;
  workspace_sha256: string;
  plan_sha256: string;
  row_count: number;
  revision: number;
  stage: "authorized" | "running" | "held" | "dispatched" | "cancelled";
  prepared_count: number;
  dispatched_count: number;
  receipts_sha256: string;
};
export type BulkNativeReceipt = {
  templateId: string;
  objectId: string;
  actionId: string;
  nonce: number;
  stateHash: string;
  previousStateHash: string | null;
  stateChangeId: string;
  snapshot: BulkSnapshot;
};
export type BulkPending = {
  action: Record<string, unknown>;
  nonce: number;
  snapshot: BulkSnapshot;
  previousStateHash: string | null;
  objectId: string | null;
  actionId?: string;
};
export type BulkBatchNative = {
  id: string;
  workspace_id: string;
  organization_id: string;
  owner_address: string;
  plan_sha256: string;
  template_name: string;
  native_template_id: string | null;
  template_dispatched: boolean;
  native_receipt: BulkNativeReceipt | null;
  native_pending: BulkPending | null;
  cancel_requested_at: number | null;
  cancelled_at: number | null;
  cancel_authorization: BulkNativeReceipt | null;
};
export type BulkNativeResult =
  | { state: "confirmed"; receipt: BulkNativeReceipt }
  | { state: "pending"; reason: string };
export const bulkWorkspaceHash = (batch: BulkBatchNative) =>
  bulkHash({
    schema: BULK_SCHEMA,
    workspaceId: batch.workspace_id,
    organizationId: batch.organization_id,
  });
const metadata = (b: BulkBatchNative) => ({
  schema: BULK_SCHEMA,
  batch_ref: b.id,
  organization_id: b.organization_id,
  workspace_sha256: bulkWorkspaceHash(b),
});
function templateMetadata(batch: BulkBatchNative) {
  return receiptMetadata(batch.template_name, {
    category: "signudoc-bulk",
    name: batch.template_name,
    description: "Authorization and dispatch receipts for an agreement batch",
  });
}
export const bulkEmptySnapshot = (
  b: BulkBatchNative,
  rowCount: number,
): BulkSnapshot =>
  ({
    ...metadata(b),
    plan_sha256: b.plan_sha256,
    row_count: rowCount,
    revision: 0,
    stage: "authorized",
    prepared_count: 0,
    dispatched_count: 0,
    receipts_sha256: bulkHash([]),
  }) as BulkSnapshot;
const dataHash = (snapshot: BulkSnapshot) =>
  `0x${bulkHash({ custom: snapshot })}`;
function templateMatches(
  t: TenantTemplateRead,
  b: BulkBatchNative,
  count: number,
  minted: number,
  privateView = false,
) {
  const actions = [...t.rawActions].sort((a, c) =>
    String((a as { name: string }).name).localeCompare(
      String((c as { name: string }).name),
    ),
  );
  return (
    t.name === b.template_name &&
    t.maxSupply === 1 &&
    t.mintedCount === minted &&
    same(actions, ACTIONS) &&
    Object.entries(templateMetadata(b)).every(
      ([key, value]) => t.metadata?.[key] === value,
    ) &&
    same(t.custom, bulkEmptySnapshot(b, count)) &&
    (!privateView ||
      (t.owner?.toLowerCase() === b.owner_address.toLowerCase() &&
        same(
          [...(t.publicCustom ?? [])].sort(),
          Object.keys(bulkEmptySnapshot(b, count)).sort(),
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
  if (out.kind !== "ok") throw new Error("Native batch read unavailable");
  return out.json;
}
/** No owner secret, fresh public reads only. Failure never permits row dispatch. */
export async function proveBulkNative(
  context: Pick<TenantContext, "transport">,
  batch: BulkBatchNative,
  receipt: BulkNativeReceipt,
): Promise<void> {
  const s = receipt.snapshot;
  if (
    s.schema !== BULK_SCHEMA ||
    s.batch_ref !== batch.id ||
    s.organization_id !== batch.organization_id ||
    s.workspace_sha256 !== bulkWorkspaceHash(batch) ||
    s.plan_sha256 !== batch.plan_sha256 ||
    !Number.isSafeInteger(s.row_count) ||
    s.row_count < 2 ||
    s.row_count > 10 ||
    !Number.isSafeInteger(s.revision) ||
    s.revision < 1 ||
    !Number.isSafeInteger(s.prepared_count) ||
    !Number.isSafeInteger(s.dispatched_count) ||
    s.dispatched_count < 0 ||
    s.dispatched_count > s.prepared_count ||
    s.prepared_count > s.row_count ||
    !["authorized", "running", "held", "dispatched", "cancelled"].includes(
      s.stage,
    ) ||
    (s.stage === "cancelled" &&
      (s.revision < 2 ||
        s.prepared_count !== 0 ||
        s.dispatched_count !== 0 ||
        s.receipts_sha256 !== bulkHash([]))) ||
    !same(
      Object.keys(s).sort(),
      Object.keys(bulkEmptySnapshot(batch, s.row_count)).sort(),
    )
  )
    throw new Error("Unsupported batch snapshot");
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
      { limit: "1" },
    ),
  ]);
  const object = parsePublicObject(o),
    template = parsePublicTemplate(t),
    actions = parseActionLogs(a),
    history = parseObjectHistory(h),
    action = actions[0],
    affected = action?.affected[0],
    latest = history.changes[0],
    kind = s.revision === 1 ? "mint" : "update";
  if (
    batch.native_template_id !== receipt.templateId ||
    object.id !== receipt.objectId ||
    object.templateId !== receipt.templateId ||
    object.owner.toLowerCase() !== batch.owner_address.toLowerCase() ||
    object.nonce !== s.revision ||
    object.stateHash !== receipt.stateHash ||
    !same(object.custom, s) ||
    template.id !== receipt.templateId ||
    !templateMatches(template, batch, s.row_count, 1) ||
    actions.length !== 1 ||
    !action ||
    action.id !== receipt.actionId ||
    action.name !== kind ||
    action.status !== "completed" ||
    action.nonce !== receipt.nonce ||
    action.account?.toLowerCase() !== batch.owner_address.toLowerCase() ||
    action.dataHash !== dataHash(s) ||
    action.affected.length !== 1 ||
    !affected ||
    affected.id !== receipt.objectId ||
    affected.templateId !== receipt.templateId ||
    affected.nextStateHash !== receipt.stateHash ||
    affected.stateChangeId !== receipt.stateChangeId ||
    (kind === "mint" &&
      (action.params.templateId !== receipt.templateId ||
        action.params.num !== 1)) ||
    (kind === "update" &&
      (action.params.id !== receipt.objectId ||
        affected.prevStateHash !== receipt.previousStateHash)) ||
    !latest ||
    latest.actionId !== receipt.actionId ||
    latest.actionName !== kind ||
    latest.objectId !== receipt.objectId ||
    latest.currentOwner?.toLowerCase() !== batch.owner_address.toLowerCase() ||
    latest.nextNonce !== s.revision ||
    latest.prevNonce !== s.revision - 1 ||
    latest.id !== receipt.stateChangeId ||
    latest.nextStateHash !== receipt.stateHash ||
    (kind === "update" && latest.prevStateHash !== receipt.previousStateHash)
  )
    throw new Error("Native batch exact readback mismatch");
}
export async function readBulkNativeRow(
  database: DbExecutor,
  id: string,
): Promise<BulkBatchNative> {
  const row = (
    await database.query<BulkBatchNative>(
      "select * from dual_bulk_batches where id=$1",
      [id],
    )
  ).rows[0];
  if (!row) throw new Error("No such batch");
  return row;
}
async function reconcile(
  context: TenantContext,
  db: DbExecutor,
  batch: BulkBatchNative,
): Promise<BulkNativeResult> {
  const intent = batch.native_pending;
  if (!intent)
    return batch.native_receipt
      ? { state: "confirmed", receipt: batch.native_receipt }
      : { state: "pending", reason: "No native authorization" };
  try {
    const logs = parseActionLogs(
      await read(
        context,
        "publicActionLogs",
        undefined,
        intent.actionId
          ? { id: intent.actionId, limit: "1" }
          : { account: batch.owner_address, limit: "25", order: "desc" },
      ),
    ).filter((a) => a.nonce === intent.nonce);
    if (logs.length !== 1)
      return {
        state: "pending",
        reason: "Native action not uniquely visible; never resend",
      };
    const action = logs[0]!,
      affected = action.affected[0];
    if (
      !affected?.nextStateHash ||
      !affected.stateChangeId ||
      !batch.native_template_id ||
      (intent.objectId !== null && affected.id !== intent.objectId)
    )
      return { state: "pending", reason: "Native batch action unresolved" };
    const receipt: BulkNativeReceipt = {
      templateId: batch.native_template_id,
      objectId: affected.id,
      actionId: action.id,
      nonce: intent.nonce,
      stateHash: affected.nextStateHash,
      previousStateHash: intent.previousStateHash,
      stateChangeId: affected.stateChangeId,
      snapshot: intent.snapshot,
    };
    await proveBulkNative(context, batch, receipt);
    await db.query("begin");
    try {
      await db.query(
        "update dual_bulk_native_writes set receipt=$3 where batch_id=$1 and revision=$2",
        [batch.id, intent.snapshot.revision, JSON.stringify(receipt)],
      );
      await db.query(
        "update dual_bulk_batches set native_receipt=$2,native_pending=null,updated_at=$3 where id=$1",
        [batch.id, JSON.stringify(receipt), context.now()],
      );
      await db.query("commit");
    } catch (error) {
      await db.query("rollback");
      throw error;
    }
    return { state: "confirmed", receipt };
  } catch {
    return {
      state: "pending",
      reason: "Native batch readback unavailable or mismatched",
    };
  }
}
/** Caller holds batch lock; desired excludes revision, which follows the pinned state. */
export async function publishBulkNative(
  context: TenantContext,
  db: DbExecutor,
  id: string,
  presence: SenderPresence,
  desired: Omit<BulkSnapshot, "revision">,
): Promise<BulkNativeResult> {
  let batch = await readBulkNativeRow(db, id);
  if (
    (batch.cancel_requested_at !== null ||
      batch.native_receipt?.snapshot.stage === "cancelled") &&
    desired.stage !== "cancelled"
  ) {
    return {
      state: "pending",
      reason: "Cancellation blocks all further batch transitions.",
    };
  }
  if (batch.native_pending) return reconcile(context, db, batch);
  if (batch.native_receipt) {
    await proveBulkNative(context, batch, batch.native_receipt);
    const { revision: _, ...current } = batch.native_receipt.snapshot;
    void _;
    if (same(current, desired))
      return { state: "confirmed", receipt: batch.native_receipt };
    if (current.stage === "cancelled")
      return {
        state: "pending",
        reason: "Confirmed cancellation is terminal.",
      };
  }
  if (!batch.native_template_id) {
    const lookup = () =>
      readNativeTemplateMatches(context, presence, batch.template_name);
    let found = await lookup();
    if (!found.matches) return { state: "pending", reason: found.detail };
    let templates = found.matches;
    if (templates.length === 0 && !batch.template_dispatched) {
      await db.query(
        "update dual_bulk_batches set template_dispatched=true,updated_at=$2 where id=$1",
        [id, context.now()],
      );
      await withSession(
        context,
        presence,
        "createTemplate",
        {
          body: {
            name: batch.template_name,
            actions: ACTIONS,
            factory: { max_supply: 1 },
            object: {
              custom: bulkEmptySnapshot(batch, desired.row_count),
              metadata: templateMetadata(batch),
            },
            public_access: {
              custom: Object.keys(bulkEmptySnapshot(batch, desired.row_count)),
            },
          },
        },
        { read: false },
      );
      found = await lookup();
      if (!found.matches) return { state: "pending", reason: found.detail };
      templates = found.matches;
    }
    if (
      templates.length !== 1 ||
      !templateMatches(templates[0]!, batch, desired.row_count, 0, true)
    )
      return {
        state: "pending",
        reason: "Template absent/mismatched; never recreated",
      };
    await db.query(
      "update dual_bulk_batches set native_template_id=$2 where id=$1",
      [id, templates[0]!.id],
    );
    batch = await readBulkNativeRow(db, id);
  }
  const credential = sessionCredential(presence);
  const snapshot: BulkSnapshot = {
    ...desired,
    revision: (batch.native_receipt?.snapshot.revision ?? 0) + 1,
  };
  const previous = batch.native_receipt,
    action: Record<string, unknown> = previous
      ? { update: { id: previous.objectId, data: { custom: snapshot } } }
      : {
          mint: {
            template_id: batch.native_template_id,
            num: 1,
            data: { custom: snapshot },
          },
        };
  const prepared = await prepareExplicit(
    context,
    credential,
    action,
    batch.owner_address,
  );
  const intent: BulkPending = {
    ...prepared,
    snapshot,
    previousStateHash: previous?.stateHash ?? null,
    objectId: previous?.objectId ?? null,
  };
  await db.query("begin");
  try {
    await db.query(
      "insert into dual_bulk_native_writes(batch_id,revision,intent,created_at) values($1,$2,$3,$4)",
      [id, snapshot.revision, JSON.stringify(intent), context.now()],
    );
    await db.query(
      "update dual_bulk_batches set native_pending=$2,updated_at=$3 where id=$1",
      [id, JSON.stringify(intent), context.now()],
    );
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    throw error;
  }
  const out = await callTenantDual(
    "executeAction",
    { credential, body: { action: prepared.action, nonce: prepared.nonce } },
    context.transport,
  );
  if (out.kind === "ok") {
    try {
      intent.actionId = parseExecuted(out.json).actionId;
      await db.query(
        "update dual_bulk_batches set native_pending=$2 where id=$1",
        [id, JSON.stringify(intent)],
      );
    } catch {
      /* committed pending intent remains */
    }
  }
  // Public action and history views can catch up at different times. Only
  // re-read the committed intent here; the execute above runs at most once.
  const dispatched = await readBulkNativeRow(db, id);
  let result = await reconcile(context, db, dispatched);
  for (const delay of context.settleDelaysMs.slice(0, 3)) {
    if (result.state === "confirmed") break;
    await context.sleep(delay);
    result = await reconcile(context, db, dispatched);
  }
  return result;
}
