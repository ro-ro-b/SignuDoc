import {
  SubmittedReceipt,
  reviewReceipt,
  receiptCheck,
  checkSubmittedLog,
  receiptReadContext,
  type ReceiptCheck,
} from "../dual-tenant/submitted-receipt.ts";
import { createHash } from "node:crypto";
import type { DbExecutor } from "../db/connection.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  sessionCredential,
  withSession,
  type SenderPresence,
} from "../dual-tenant/authority.ts";
import { callTenantDual } from "../dual-tenant/client.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import {
  parseActionLogs,
  parseExecuted,
  type TenantTemplateRead,
} from "../dual-tenant/contract.ts";
import { readNativeTemplateMatches } from "../dual-tenant/native-template-lookup.ts";
import {
  prepareExplicit,
  readPublicTemplate,
  readPublicObject,
  readObjectHistory,
  readActionLog,
} from "../dual-tenant/ledger.ts";
import { TenantError } from "../dual-tenant/protocol.ts";

export type EventKind = "opening" | "proposal" | "acceptance";
export type Receipt = {
  objectId: string;
  actionId: string;
  changeId: string;
  stateHash: string;
};
export type Snapshot = {
  schema: "signudoc-work-order-v1";
  case_id: string;
  organization_id: string;
  workspace_sha256: string;
  counterpart_sha256: string;
  revision: number;
  event: EventKind;
  terms_sha256: string;
  pdf_sha256: string;
  previous_object: string;
  previous_action: string;
  previous_hash: string;
  reused_object: string;
  reused_action: string;
};
export type NativeVersion = {
  order_id: string;
  revision: number;
  kind: EventKind;
  actor: string;
  snapshot: Snapshot;
  template_claimed: boolean;
  public_template_name: string | null;
  template_id: string | null;
  nonce: number | null;
  action_id: string | null;
  receipt: Receipt | null;
};
export const hashBytes = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
export const hashValue = (value: unknown) => hashBytes(canonicalJson(value));
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
export const unproved = () =>
  new TenantError(
    "not_ready",
    "Dual has not confirmed the exact work-order version. Refresh its record or resume the saved action.",
    409,
  );
const rule = [{ access: { type: "private" }, name: "mint" }];
const name = (v: NativeVersion) =>
  v.public_template_name ?? `sd-wo-${v.order_id.replaceAll("-", "")}-${v.revision}`;
const metadata = (v: NativeVersion) => receiptMetadata(name(v), {
  name: name(v),
  category: "signudoc-work-order",
  description: "A work-order version or acceptance",
});
const initial = (v: NativeVersion) =>
  Object.fromEntries(
    Object.keys(v.snapshot).map((k) => [
      k,
      k === "schema" ? v.snapshot.schema : "pending",
    ]),
  );
function matches(
  t: TenantTemplateRead,
  v: NativeVersion,
  supply: number,
  privateRead = false,
) {
  return (
    t.name === name(v) &&
    t.maxSupply === 1 &&
    t.mintedCount === supply &&
    same(t.rawActions, rule) &&
    Object.entries(metadata(v)).every(([k, val]) => t.metadata?.[k] === val) &&
    same(t.custom, initial(v)) &&
    (!privateRead ||
      (t.owner?.toLowerCase() === v.actor &&
        same(
          [...(t.publicCustom ?? [])].sort(),
          Object.keys(v.snapshot).sort(),
        )))
  );
}
/** This template has exactly one private mint and no further action. */
export async function proveWorkOrderVersion(
  c: TenantContext,
  v: NativeVersion,
  r: Receipt,
  submitted?: ReceiptCheck,
) {
  if (!v.template_id || v.nonce === null) throw unproved();
  const [o, t, h, l] = await Promise.all([
    readPublicObject(c, r.objectId),
    readPublicTemplate(c, v.template_id),
    readObjectHistory(c, r.objectId, 2),
    readActionLog(c, r.actionId),
  ]);
  if (
    submitted &&
    [o, t, h, l].some((r) => r.state === "missing") &&
    [o, t, h, l].every((r) => r.state !== "unreadable")
  )
    throw new SubmittedReceipt(submitted);
  if (
    o.state !== "ok" ||
    t.state !== "ok" ||
    h.state !== "ok" ||
    l.state !== "ok"
  )
    throw unproved();
  const obj = o.data,
    change = h.data.changes[0],
    action = l.data[0],
    affected = action?.affected[0];
  if (
    obj.id !== r.objectId ||
    obj.templateId !== v.template_id ||
    obj.owner.toLowerCase() !== v.actor ||
    obj.nonce !== 1 ||
    !same(obj.custom, v.snapshot) ||
    obj.stateHash !== r.stateHash ||
    t.data.id !== v.template_id ||
    !matches(t.data, v, 1) ||
    h.data.more ||
    h.data.changes.length !== 1 ||
    change?.id !== r.changeId ||
    change.actionName !== "mint" ||
    change.actionId !== r.actionId ||
    change.objectId !== r.objectId ||
    change.currentOwner?.toLowerCase() !== v.actor ||
    change.prevNonce !== 0 ||
    change.nextNonce !== 1 ||
    change.nextStateHash !== r.stateHash ||
    l.data.length !== 1 ||
    action?.id !== r.actionId ||
    action.account?.toLowerCase() !== v.actor ||
    action.nonce !== v.nonce ||
    action.name !== "mint" ||
    action.status !== "completed" ||
    action.params.templateId !== v.template_id ||
    action.params.num !== 1 ||
    action.dataHash !== "0x" + hashValue({ custom: v.snapshot }) ||
    action.affected.length !== 1 ||
    affected?.id !== r.objectId ||
    affected.templateId !== v.template_id ||
    affected.nextStateHash !== r.stateHash ||
    affected.stateChangeId !== r.changeId
  )
    throw unproved();
}
export async function reconcileWorkOrder(
  c: TenantContext,
  db: DbExecutor,
  v: NativeVersion,
  check?: ReceiptCheck,
) {
  if (v.action_id && v.nonce !== null) {
    check = receiptCheck(
      c,
      v,
      {
        area: "negotiations",
        id: v.order_id,
        kind: v.kind,
        reference: String(v.revision),
      },
      check,
    );
    c = receiptReadContext(c);
  }
  const out = await callTenantDual(
    "publicActionLogs",
    {
      credential: { kind: "none" },
      query: v.action_id
        ? { id: v.action_id, limit: "1" }
        : { account: v.actor, order: "desc", limit: "25" },
    },
    c.transport,
  );
  if (check && out.kind === "refused" && out.status === 404)
    throw new SubmittedReceipt(check);
  if (out.kind !== "ok") throw unproved();
  const returned = parseActionLogs(out.json);
  if (check)
    checkSubmittedLog(
      returned,
      v,
      check,
      "0x" + hashValue({ custom: v.snapshot }),
    );
  const logs = returned.filter(
    (a) => a.account?.toLowerCase() === v.actor && a.nonce === v.nonce,
  );
  const a = logs[0],
    obj = a?.affected[0];
  if (logs.length !== 1 || !a || !obj?.nextStateHash || !obj.stateChangeId)
    throw unproved();
  const receipt = {
    objectId: obj.id,
    actionId: a.id,
    stateHash: obj.nextStateHash,
    changeId: obj.stateChangeId,
  };
  await proveWorkOrderVersion(c, v, receipt, check);
  if (check && c.now() >= check.until) throw reviewReceipt();
  await db.query(
    "update dual_work_order_versions set receipt=$3,action_id=$4 where order_id=$1 and revision=$2",
    [v.order_id, v.revision, receipt, a.id],
  );
  return receipt;
}
/** Caller holds the case lock. Save intent before either write; reconcile uncertain replies by scoped read only. */
export async function publishWorkOrderVersion(
  c: TenantContext,
  db: DbExecutor,
  p: SenderPresence,
  v: NativeVersion,
  authorize: () => Promise<void>,
) {
  if (v.receipt) {
    await proveWorkOrderVersion(c, v, v.receipt);
    return v.receipt;
  }
  if (v.nonce !== null) return reconcileWorkOrder(c, db, v);
  const key = [v.order_id, v.revision];
  if (!v.template_id) {
    const lookup = () => readNativeTemplateMatches(c, p, name(v));
    let found = await lookup();
    if (!found.matches) throw unproved();
    if (!found.matches.length && !v.template_claimed) {
      await authorize();
      await db.query(
        "update dual_work_order_versions set template_claimed=true where order_id=$1 and revision=$2",
        key,
      );
      const created = await withSession(
        c,
        p,
        "createTemplate",
        {
          body: {
            name: name(v),
            actions: rule,
            factory: { max_supply: 1 },
            object: { custom: initial(v), metadata: metadata(v) },
            public_access: { custom: Object.keys(v.snapshot) },
          },
        },
        { read: false },
      );
      if (created.kind !== "ok" && created.kind !== "uncertain") {
        await db.query(
          "update dual_work_order_versions set template_claimed=false where order_id=$1 and revision=$2",
          key,
        );
        throw unproved();
      }
      found = await lookup();
    }
    const t = found.matches?.[0];
    if (found.matches?.length !== 1 || !t || !matches(t, v, 0, true))
      throw unproved();
    v.template_id = t.id;
    await db.query(
      "update dual_work_order_versions set template_id=$3 where order_id=$1 and revision=$2",
      [...key, t.id],
    );
  }
  const credential = sessionCredential(p),
    prepared = await prepareExplicit(
      c,
      credential,
      {
        mint: {
          template_id: v.template_id,
          num: 1,
          data: { custom: v.snapshot },
        },
      },
      v.actor,
    );
  await authorize();
  await db.query(
    "update dual_work_order_versions set nonce=$3 where order_id=$1 and revision=$2",
    [...key, prepared.nonce],
  );
  v.nonce = prepared.nonce;
  const out = await callTenantDual(
    "executeAction",
    { credential, body: prepared },
    c.transport,
  );
  if (out.kind === "ok") {
    try {
      v.action_id = parseExecuted(out.json).actionId;
    } catch {
      /* read the explicit account nonce */
    }
    if (v.action_id)
      await db.query(
        "update dual_work_order_versions set action_id=$3 where order_id=$1 and revision=$2",
        [...key, v.action_id],
      );
  } else if (out.kind !== "uncertain") {
    await db.query(
      "update dual_work_order_versions set nonce=null where order_id=$1 and revision=$2",
      key,
    );
    throw new TenantError(
      "dual_refused",
      "Dual refused this work-order action. Check funding and current access before resuming.",
      409,
    );
  }
  if (v.action_id) return reconcileWorkOrder(c, db, v);
  for (const delay of [0, ...c.settleDelaysMs.slice(0, 2)]) {
    if (delay) await c.sleep(delay);
    try {
      return await reconcileWorkOrder(c, db, v);
    } catch {
      /* read-only retry */
    }
  }
  throw unproved();
}
import { receiptMetadata } from "../dual-workspace/public-receipt-name.ts";
