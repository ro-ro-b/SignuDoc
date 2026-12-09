import { createHash } from "node:crypto";
import { newPublicReceiptName, receiptMetadata } from "../dual-workspace/public-receipt-name.ts";
import { queryOne, type DbExecutor } from "../db/connection.ts";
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
import {
  prepareExplicit,
  readActionLog,
  readObjectHistory,
  readPublicObject,
  readPublicTemplate,
} from "../dual-tenant/ledger.ts";
import { readNativeTemplateMatches } from "../dual-tenant/native-template-lookup.ts";
import { TenantError } from "../dual-tenant/protocol.ts";

export const digest = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
export type Kind = "authorize" | "revoke";
export type Scope = {
  schema: "signudoc-verified-events-v1";
  scope: "agreement.completed.v1";
  subscription_id: string;
  organization_id: string;
  workspace_sha256: string;
  destination_sha256: string;
  signing_key_sha256: string;
  authorized_after_ms: number;
};
type Snapshot = Scope & {
  event: Kind;
  policy_object_id: string;
  policy_action_id: string;
};
export type NativeReceipt = {
  objectId: string;
  actionId: string;
  stateHash: string;
  changeId: string;
};
type Action = {
  subscription_id: string;
  kind: Kind;
  actor: string;
  snapshot: Snapshot;
  template_id: string | null;
  public_template_name: string | null;
  template_claimed: boolean;
  nonce: number | null;
  action_id: string | null;
  receipt: NativeReceipt | null;
};
export const pending = () =>
  new TenantError(
    "not_ready",
    "Dual has not confirmed the exact notification policy. Check the saved request again.",
    409,
  );
const templateName = (a: Action) =>
  a.public_template_name ?? ("sd-events-" + a.subscription_id.replaceAll("-", ""));
const rules = [
  { name: "mint", access: { type: "private" } },
  { name: "update" },
];
const metadata = (a: Action) => receiptMetadata(templateName(a), {
  category: "signudoc-events",
  name: templateName(a),
  description: "Workspace agreement completion notification policy",
});
const empty = (a: Action) =>
  Object.fromEntries(
    Object.keys(a.snapshot).map((k) => [
      k,
      k === "schema"
        ? a.snapshot.schema
        : k === "subscription_id"
          ? a.subscription_id
          : "pending",
    ]),
  );
function templateMatches(
  t: TenantTemplateRead,
  a: Action,
  minted: number,
  privateRead = false,
) {
  return (
    t.name === templateName(a) &&
    t.maxSupply === 1 &&
    t.mintedCount === minted &&
    same(
      [...t.rawActions].sort((x, y) =>
        String((x as { name: string }).name).localeCompare(
          String((y as { name: string }).name),
        ),
      ),
      rules,
    ) &&
    same(t.custom, empty(a)) &&
    Object.entries(metadata(a)).every(([k, v]) => t.metadata?.[k] === v) &&
    (!privateRead ||
      (t.owner?.toLowerCase() === a.actor &&
        same(
          [...(t.publicCustom ?? [])].sort(),
          Object.keys(a.snapshot).sort(),
        )))
  );
}
export const readEvent = (db: DbExecutor, id: string, kind: Kind) =>
  queryOne<Action>(
    db,
    "select * from dual_completion_policies where subscription_id=$1 and kind=$2",
    [id, kind],
  );

/** Public reads only. Revocation must be the second change of the original authorization. */
export async function provePolicy(
  c: TenantContext,
  a: Action,
  receipt: NativeReceipt,
  grant?: NativeReceipt,
) {
  if (
    !a.template_id ||
    a.nonce === null ||
    a.snapshot.event !== a.kind ||
    a.snapshot.subscription_id !== a.subscription_id
  )
    throw pending();
  const [o, t, l, h] = await Promise.all([
    readPublicObject(c, receipt.objectId),
    readPublicTemplate(c, a.template_id),
    readActionLog(c, receipt.actionId),
    readObjectHistory(c, receipt.objectId, 3),
  ]);
  if (
    o.state !== "ok" ||
    t.state !== "ok" ||
    l.state !== "ok" ||
    h.state !== "ok"
  )
    throw pending();
  const object = o.data,
    log = l.data[0],
    affected = log?.affected[0],
    latest = h.data.changes[0];
  const update = a.kind === "revoke",
    version = update ? 2 : 1,
    name = update ? "update" : "mint";
  if (
    object.id !== receipt.objectId ||
    object.owner.toLowerCase() !== a.actor ||
    object.templateId !== a.template_id ||
    object.stateHash !== receipt.stateHash ||
    object.nonce !== version ||
    !same(object.custom, a.snapshot) ||
    t.data.id !== a.template_id ||
    !templateMatches(t.data, a, 1) ||
    l.data.length !== 1 ||
    log?.id !== receipt.actionId ||
    log.status !== "completed" ||
    log.name !== name ||
    log.account?.toLowerCase() !== a.actor ||
    log.nonce !== a.nonce ||
    log.dataHash !== "0x" + digest({ custom: a.snapshot }) ||
    log.affected.length !== 1 ||
    affected?.id !== receipt.objectId ||
    affected.templateId !== a.template_id ||
    affected.nextStateHash !== receipt.stateHash ||
    affected.stateChangeId !== receipt.changeId ||
    h.data.more ||
    h.data.changes.length !== version ||
    latest?.id !== receipt.changeId ||
    latest.actionId !== receipt.actionId ||
    latest.actionName !== name ||
    latest.objectId !== receipt.objectId ||
    latest.currentOwner?.toLowerCase() !== a.actor ||
    latest.prevNonce !== version - 1 ||
    latest.nextNonce !== version ||
    latest.nextStateHash !== receipt.stateHash ||
    (update
      ? !grant ||
        grant.objectId !== receipt.objectId ||
        log.params.id !== grant.objectId ||
        affected.prevStateHash !== grant.stateHash ||
        latest.prevStateHash !== grant.stateHash ||
        h.data.changes[1]?.actionId !== grant.actionId ||
        h.data.changes[1]?.id !== grant.changeId ||
        h.data.changes[1]?.nextStateHash !== grant.stateHash
      : log.params.templateId !== a.template_id || log.params.num !== 1)
  )
    throw pending();
}

async function reconcile(
  c: TenantContext,
  db: DbExecutor,
  a: Action,
  grant?: NativeReceipt,
) {
  const outcome = await callTenantDual(
    "publicActionLogs",
    {
      credential: { kind: "none" },
      query: a.action_id
        ? { id: a.action_id, limit: "1" }
        : { account: a.actor, order: "desc", limit: "25" },
    },
    c.transport,
  );
  if (outcome.kind !== "ok") throw pending();
  const matches = parseActionLogs(outcome.json).filter(
    (l) => l.nonce === a.nonce && l.account?.toLowerCase() === a.actor,
  );
  const log = matches[0],
    obj = log?.affected[0];
  if (matches.length !== 1 || !log || !obj?.nextStateHash || !obj.stateChangeId)
    throw pending();
  const receipt = {
    objectId: obj.id,
    actionId: log.id,
    stateHash: obj.nextStateHash,
    changeId: obj.stateChangeId,
  };
  await provePolicy(c, a, receipt, grant);
  await db.query(
    "update dual_completion_policies set receipt=$3,action_id=$4 where subscription_id=$1 and kind=$2",
    [a.subscription_id, a.kind, receipt, receipt.actionId],
  );
  return receipt;
}

/** The caller serializes operations by subscription. Intent and nonce are committed before dispatch. */
export async function publishPolicy(
  c: TenantContext,
  db: DbExecutor,
  p: SenderPresence,
  input: {
    actor: string;
    scope: Scope;
    kind: Kind;
    grant?: Action;
    authorize: () => Promise<void>;
  },
) {
  const { scope, kind, actor, grant } = input,
    prior = grant?.receipt ?? undefined;
  const snapshot: Snapshot = {
    ...scope,
    event: kind,
    policy_object_id: prior?.objectId ?? "",
    policy_action_id: prior?.actionId ?? "",
  };
  await db.query(
    `insert into dual_completion_policies(subscription_id,kind,actor,snapshot,template_id,public_template_name)
    values($1,$2,$3,$4,$5,$6) on conflict do nothing`,
    [
      scope.subscription_id,
      kind,
      actor,
      snapshot,
      kind === "revoke" ? grant?.template_id : null,
      kind === "revoke"
        ? grant?.public_template_name ?? null
        : newPublicReceiptName(),
    ],
  );
  const a = (await readEvent(db, scope.subscription_id, kind))!;
  if (a.actor !== actor || !same(a.snapshot, snapshot)) throw pending();
  if (a.receipt) {
    await provePolicy(c, a, a.receipt, prior);
    return a.receipt;
  }
  if (a.nonce !== null) return reconcile(c, db, a, prior);
  if (!a.template_id) {
    const lookup = () => readNativeTemplateMatches(c, p, templateName(a));
    let found = await lookup();
    if (!found.matches) throw pending();
    if (found.matches.length === 0 && !a.template_claimed) {
      await db.query(
        "update dual_completion_policies set template_claimed=true where subscription_id=$1 and kind=$2",
        [a.subscription_id, kind],
      );
      const resetTemplate = () =>
        db.query(
          "update dual_completion_policies set template_claimed=false where subscription_id=$1 and kind=$2",
          [a.subscription_id, kind],
        );
      try {
        await input.authorize();
      } catch (error) {
        await resetTemplate();
        throw error;
      }
      const created = await withSession(
        c,
        p,
        "createTemplate",
        {
          body: {
            name: templateName(a),
            actions: rules,
            factory: { max_supply: 1 },
            object: { custom: empty(a), metadata: metadata(a) },
            public_access: { custom: Object.keys(snapshot) },
          },
        },
        { read: false },
      );
      if (created.kind !== "ok" && created.kind !== "uncertain") {
        await resetTemplate();
        throw pending();
      }
      found = await lookup();
    }
    const t = found.matches?.[0];
    if (found.matches?.length !== 1 || !t || !templateMatches(t, a, 0, true))
      throw pending();
    a.template_id = t.id;
    await db.query(
      "update dual_completion_policies set template_id=$3 where subscription_id=$1 and kind=$2",
      [a.subscription_id, kind, t.id],
    );
  }
  const action =
    kind === "revoke"
      ? { update: { id: prior!.objectId, data: { custom: snapshot } } }
      : {
          mint: {
            template_id: a.template_id,
            num: 1,
            data: { custom: snapshot },
          },
        };
  const credential = sessionCredential(p),
    prepared = await prepareExplicit(c, credential, action, actor);
  await db.query(
    "update dual_completion_policies set nonce=$3 where subscription_id=$1 and kind=$2",
    [a.subscription_id, kind, prepared.nonce],
  );
  a.nonce = prepared.nonce;
  const resetNonce = () =>
    db.query(
      "update dual_completion_policies set nonce=null where subscription_id=$1 and kind=$2",
      [a.subscription_id, kind],
    );
  try {
    await input.authorize();
  } catch (error) {
    await resetNonce();
    throw error;
  }
  const result = await callTenantDual(
    "executeAction",
    { credential, body: prepared },
    c.transport,
  );
  if (result.kind === "ok") {
    try {
      a.action_id = parseExecuted(result.json).actionId;
    } catch {
      /* read by account and committed nonce */
    }
    if (a.action_id)
      await db.query(
        "update dual_completion_policies set action_id=$3 where subscription_id=$1 and kind=$2",
        [a.subscription_id, kind, a.action_id],
      );
  } else if (result.kind !== "uncertain") {
    // A definite refusal is safe to prepare again. No possibly accepted nonce is cleared.
    await db.query(
      "update dual_completion_policies set nonce=null where subscription_id=$1 and kind=$2",
      [a.subscription_id, kind],
    );
    throw new TenantError(
      "dual_refused",
      "Dual refused this notification policy. Check workspace funding and access.",
      409,
    );
  }
  for (const delay of [0, ...c.settleDelaysMs.slice(0, 2)]) {
    if (delay) await c.sleep(delay);
    try {
      return await reconcile(c, db, a, prior);
    } catch {
      /* read-only retry */
    }
  }
  throw pending();
}
