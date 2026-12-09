import { workspaceNetwork, type WorkspaceNetwork } from "../dual-workspace/protocol.ts";
import { newPublicReceiptName, receiptMetadata } from "../dual-workspace/public-receipt-name.ts";
import { reminderNativeAuthority } from "./reminder-fee-authority.ts";
import { SubmittedReceipt, reviewReceipt, receiptCheck, checkSubmittedLog, receiptReadContext, type ReceiptCheck } from "./submitted-receipt.ts";
import { createHash } from "node:crypto";
import { queryOne, type DbExecutor } from "../db/connection.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  sessionCredential,
  withSession,
  type SenderPresence,
} from "./authority.ts";
import { callTenantDual } from "./client.ts";
import type { TenantContext } from "./context.ts";
import {
  parseActionLogs,
  parseExecuted,
  type TenantTemplateRead,
} from "./contract.ts";
import {
  prepareExplicit,
  readActionLog,
  readObjectHistory,
  readPublicObject,
  readPublicTemplate,
} from "./ledger.ts";
import { readNativeTemplateMatches } from "./native-template-lookup.ts";
import { lockTenantEnvelope } from "./draft.ts";
import { TenantError } from "./protocol.ts";

export const digest = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
export type Kind = "grant" | "exercise" | "revoke";
export type Scope = {
  schema: "signudoc-agreement-reminder-v1";
  scope: "one_recipient_reminder";
  grant_id: string;
  organization_id: string;
  workspace_sha256: string;
  agreement_object_id: string;
  source_sha256: string;
  manifest_sha256: string;
  member_sha256: string;
  recipient_sha256: string;
  position: number;
  expires_at: number;
  agreement_action_id: string;
  agreement_state_hash: string;
};
export type IntakeScope = {
  schema: "signudoc-request-form-v1";
  scope: "request_form" | "accepted_request";
  grant_id: string;
  form_id: string;
  organization_id: string;
  workspace_sha256: string;
  template_sha256: string;
  form_sha256: string;
  expires_at: number;
  application_sha256: string;
};
export type LinkScope = {
  schema: "signudoc-signing-link-replacement-v1";
  scope: "replace_pending_signing_link";
  record_version: 2;
  grant_id: string;
  organization_id: string;
  agreement_object_id: string;
  manifest_sha256: string;
  source_sha256: string;
  agreement_action_id: string;
  agreement_state_hash: string;
  turn_action_id: string;
  position: number;
  expires_at: number;
  link_pair_sha256: string;
};
export type TimerScope = {
  schema: "signudoc-timed-reminder-v1";
  scope: "send_one_reminder";
  review_sha256: string;
  grant_id: string;
  organization_id: string;
  workspace_sha256: string;
  agreement_object_id: string;
  manifest_sha256: string;
  source_sha256: string;
  agreement_action_id: string;
  agreement_state_hash: string;
  turn_action_id: string;
  recipient_sha256: string;
  position: number;
  due_at: number;
  expires_at: number;
  invitation_expires_at: number;
  revoke_policy: "owner_until_handoff";
};
export type PaymentScope = {
  schema: "signudoc-stripe-test-payment-v1";
  scope: "verified_payment";
  grant_id: string;
  organization_id: string;
  workspace_sha256: string;
  agreement_object_id: string;
  completion_action_id: string;
  manifest_sha256: string;
  sealed_pdf_sha256: string;
  terms_sha256: string;
  provider_receipt_sha256: string;
};
export type IntegrationScope = {
  schema: "signudoc-template-integration-v1";
  scope: "draft_and_embed_one_guest";
  grant_id: string;
  organization_id: string;
  workspace_sha256: string;
  template_sha256: string;
  origin_sha256: string;
  credential_sha256: string;
  expires_at: number;
};
export type ClosureScope = {
  schema: "signudoc-closure-v1";
  scope: "verified_guest_decline_or_deadline";
  grant_id: string; organization_id: string; workspace_sha256: string;
  agreement_object_id: string; manifest_sha256: string; source_sha256: string;
  expires_at: number; issued_action_id: string; issued_state_hash: string;
  decision: "armed" | "declined" | "expired"; actor_scope: string; position: number;
  decided_at: number; actor_sha256: string; reason_sha256: string; retained_sha256: string;
  last_stage: string; last_action_id: string; last_state_hash: string;
};
export type FairfaxScope = {
  schema: "signudoc-fairfax-notarization-v1"; scope: "fairfax_qa_notarization";
  grant_id: string; organization_id: string; workspace_sha256: string;
  review_sha256: string; request_commitment_sha256: string; source_sha256: string;
  provider_evidence_sha256: string; finalized_pdf_sha256: string;
};
type EventScope = FairfaxScope | Scope | IntakeScope | LinkScope | TimerScope | PaymentScope | IntegrationScope | ClosureScope;
type Snapshot = EventScope & {
  event: Kind;
  grant_object_id: string;
  grant_action_id: string;
};
/** A native object may be the full legacy scope or the one-field projection
 * of a new private closure policy. The database journal always holds Snapshot. */
type NativeSnapshot = Snapshot | { fingerprint: string };
export type NativeReceipt = {
  objectId: string;
  actionId: string;
  stateHash: string;
  changeId: string;
};
type Action = {
  grant_id: string;
  kind: Kind;
  actor: string;
  snapshot: Snapshot;
  template_id: string | null;
  public_template_name: string | null;
  template_claimed: boolean;
  nonce: number | null;
  action_id: string | null;
  receipt: NativeReceipt | null;
  closure_native_mode?: "legacy" | "private-fingerprint-v1";
  closure_fingerprint_salt?: string;
};
export const pending = () =>
  new TenantError(
    "not_ready",
    "Dual has not confirmed the exact authorization record. Check again to read back the saved request.",
    409,
  );
const eventTypes = {
  "signudoc-fairfax-notarization-v1": {table: "dual_fairfax_actions", prefix:"fairfax", category:"signudoc-notarization", description:"One Fairfax QA notarization authorization or completion"},
  "signudoc-timed-reminder-v1": {
    table: "dual_tenant_timer_actions",
    prefix: "timer",
    category: "signudoc-timed-reminder",
    description: "One owner-scheduled guest reminder",
  },
  "signudoc-agreement-reminder-v1": {
    table: "dual_tenant_reminder_actions",
    prefix: "del",
    category: "signudoc-reminder",
    description: "Single agreement reminder delegation",
  },
  "signudoc-request-form-v1": {
    table: "dual_intake_actions",
    prefix: "intake",
    category: "signudoc-intake",
    description: "Reusable request form and reviewed application",
  },
  "signudoc-signing-link-replacement-v1": {
    table: "dual_invitation_control_actions",
    prefix: "link",
    category: "signudoc-signing-link",
    description: "Replacement of one pending signing invitation",
  },
  "signudoc-stripe-test-payment-v1": {
    table: "dual_payment_actions",
    prefix: "pay",
    category: "signudoc-payments",
    description: "Verified test payment for a signed agreement",
  },
  "signudoc-template-integration-v1": {
    table: "dual_integration_actions",
    prefix: "api",
    category: "signudoc-integration",
    description: "Scoped template draft and embedded guest signing",
  },
  "signudoc-closure-v1": {
    table: "dual_tenant_closure_actions",
    prefix: "closure",
    category: "signudoc-closure",
    description: "Agreement closure policy and owner-attested decision",
  },
} as const;
const envelopePolicyTables: Partial<Record<EventScope["schema"], string>> = {
  "signudoc-agreement-reminder-v1": "dual_tenant_reminder_grants",
  "signudoc-closure-v1": "dual_tenant_closure_policies",
  "signudoc-signing-link-replacement-v1": "dual_invitation_controls",
  "signudoc-timed-reminder-v1": "dual_tenant_reminder_timers",
};
const eventTable = (schema: Snapshot["schema"]) => eventTypes[schema].table;
const privateClosure = (a: Action) => {
  if (a.snapshot.schema !== "signudoc-closure-v1") return false;
  if (a.closure_native_mode === "legacy") return false;
  if (a.closure_native_mode !== "private-fingerprint-v1" || !/^[a-f\d]{64}$/i.test(a.closure_fingerprint_salt ?? "")) throw pending();
  return true;
};
/** The opening never leaves the policy row. Reject malformed inputs instead
 * of accidentally making a public commitment with an unbound owner or salt. */
export const closureFingerprint = (input: {
  network?: WorkspaceNetwork;
  issuer: string;
  salt: string;
  snapshot: unknown;
}) => {
  if (!/^0x[a-f\d]{40}$/i.test(input.issuer) || !/^[a-f\d]{64}$/i.test(input.salt)) throw pending();
  return digest({
    format: "signudoc.private-closure-fingerprint.v1",
    network: input.network === "mainnet" ? "Dual Mainnet" : "Dual Sandbox",
    issuer: input.issuer.toLowerCase(),
    salt: input.salt.toLowerCase(),
    snapshot: input.snapshot,
  });
};
/** Full closure scopes remain in SignuDoc. New policies publish only this
 * salted, owner-bound commitment to Dual. */
const nativeSnapshot = (a: Action, network: WorkspaceNetwork = "sandbox"): NativeSnapshot => {
  if (!privateClosure(a)) return a.snapshot;
  return { fingerprint: closureFingerprint({ network, issuer: a.actor, salt: a.closure_fingerprint_salt!, snapshot: a.snapshot }) };
};
export const nativeEventDataHash = (action: Action, network: WorkspaceNetwork = "sandbox") =>
  "0x" + digest({ custom: nativeSnapshot(action, network) });
const templateName = (a: Action) => a.public_template_name ?? (privateClosure(a)
  ? `receipt-${digest({ format: "signudoc.closure-receipt-name.v1", grant_id: a.grant_id }).slice(0, 32)}`
  : `sd-${eventTypes[a.snapshot.schema].prefix}-${a.kind === "exercise" ? "e" : "g"}-${a.grant_id.replaceAll("-", "")}`);
const rules = (kind: Kind) =>
  kind === "exercise"
    ? [{ name: "mint", access: { type: "private" } }]
    : [{ name: "mint", access: { type: "private" } }, { name: "update" }];
const metadata = (a: Action) => receiptMetadata(templateName(a), {
  category: eventTypes[a.snapshot.schema].category, name: templateName(a), description: eventTypes[a.snapshot.schema].description,
});
const empty = (a: Action) =>
  Object.fromEntries(
    Object.keys(nativeSnapshot(a)).map((k) => [
      k,
      k === "fingerprint" ? "" : k === "schema"
        ? a.snapshot.schema
        : k === "grant_id"
          ? a.grant_id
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
      rules(a.kind),
    ) &&
    same(t.custom, empty(a)) &&
    (privateClosure(a)
      ? same(t.metadata, metadata(a))
      : Object.entries(metadata(a)).every(([k, v]) => t.metadata?.[k] === v)) &&
    (!privateRead ||
      (t.owner?.toLowerCase() === a.actor &&
        same(
          [...(t.publicCustom ?? [])].sort(),
          Object.keys(nativeSnapshot(a)).sort(),
        )))
  );
}
export const readEvent = (
  db: DbExecutor,
  id: string,
  kind: Kind,
  schema: Snapshot["schema"] = "signudoc-agreement-reminder-v1",
) =>
  queryOne<Action>(
    db,
    schema === "signudoc-closure-v1"
      ? `select a.*,p.native_mode as closure_native_mode,p.salt as closure_fingerprint_salt from dual_tenant_closure_actions a join dual_tenant_closure_policies p on p.id=a.grant_id where a.grant_id=$1 and a.kind=$2`
      : `select * from ${eventTable(schema)} where grant_id=$1 and kind=$2`,
    [id, kind],
  );

/** Public reads only. Revocation must be the second change of the original grant. */
export async function proveEvent(
  c: TenantContext,
  a: Action,
  receipt: NativeReceipt,
  grant?: NativeReceipt,
  submitted?: ReceiptCheck,
) {
  if (
    !a.template_id ||
    a.nonce === null ||
    a.snapshot.event !== a.kind ||
    a.snapshot.grant_id !== a.grant_id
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
  ) {
    if (submitted && [o,t,l,h].some(r => r.state === "missing") &&
        [o,t,l,h].every(r => r.state !== "unreadable")) throw new SubmittedReceipt(submitted);
    if (a.snapshot.schema === "signudoc-closure-v1" && [o,t,l,h].every(r => r.state !== "missing")) {
      throw new TenantError("dual_unavailable","Dual's closure readback is temporarily unavailable.",503);
    }
    throw pending();
  }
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
    !same(object.custom, nativeSnapshot(a, workspaceNetwork(c.transport.bases))) ||
    (privateClosure(a) && !same(object.metadata, metadata(a))) ||
    t.data.id !== a.template_id ||
    !templateMatches(t.data, a, 1) ||
    l.data.length !== 1 ||
    log?.id !== receipt.actionId ||
    log.status !== "completed" ||
    log.name !== name ||
    log.account?.toLowerCase() !== a.actor ||
    log.nonce !== a.nonce ||
    log.dataHash !== nativeEventDataHash(a, workspaceNetwork(c.transport.bases)) ||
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

export async function reconcileNativeEvent(
  c: TenantContext,
  db: DbExecutor,
  a: Action,
  grant?: NativeReceipt,
  check?: ReceiptCheck,
) {
  if (a.action_id && a.nonce !== null && a.snapshot.schema === "signudoc-request-form-v1" && (a.kind === "grant" || a.kind === "exercise")) {
    check = receiptCheck(c, a, { area: "intake", id: a.snapshot.form_id, kind: a.kind, reference: a.grant_id }, check);
    c = receiptReadContext(c);
  }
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
  if (check && outcome.kind === "refused" && outcome.status === 404) throw new SubmittedReceipt(check);
  if (outcome.kind !== "ok") throw pending();
  const logs = parseActionLogs(outcome.json);
  if (check) checkSubmittedLog(logs, a, check, nativeEventDataHash(a, workspaceNetwork(c.transport.bases)));
  const matches = logs.filter(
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
  await proveEvent(c, a, receipt, grant, check);
  if (check && c.now() >= check.until) throw reviewReceipt();
  await db.query(
    `update ${eventTable(a.snapshot.schema)} set receipt=$3,action_id=$4 where grant_id=$1 and kind=$2`,
    [a.grant_id, a.kind, receipt, receipt.actionId],
  );
  return receipt;
}

/** The pending marker was committed before this transaction. Serialize signer,
 * withdrawal and correction changes with the final native write authorization. */
async function dispatchChecked<T>(
  db: DbExecutor,
  p: SenderPresence,
  grantId: string,
  schema: Snapshot["schema"],
  authorize: (() => Promise<void>) | undefined,
  run: () => Promise<T>,
  releaseUnsent: () => Promise<unknown>,
  beforeDispatch?: () => Promise<void>,
): Promise<T> {
  if (!authorize) {
    try {
      await beforeDispatch?.();
    } catch (error) {
      await releaseUnsent();
      throw error;
    }
    return run();
  }
  const policyTable = envelopePolicyTables[schema];
  if (!policyTable) throw pending();
  let dispatched = false;
  await db.query("begin");
  try {
    const row = await queryOne<{ envelope_id: string }>(
      db,
      `select envelope_id from ${policyTable} where id=$1`,
      [grantId],
    );
    if (
      !row ||
      !(await lockTenantEnvelope(db, p.workspace.id, row.envelope_id))
    )
      throw pending();
    await db.query("select dual_tenant_withdrawal_lock($1)", [row.envelope_id]);
    await authorize();
    await beforeDispatch?.();
    dispatched = true;
    const result = await run();
    await db.query("commit");
    return result;
  } catch (error) {
    await db.query("rollback");
    if (!dispatched) await releaseUnsent();
    throw error;
  }
}
/** The caller serializes operations by envelope. Intent and nonce are committed before dispatch. */
export async function publishEvent(
  c: TenantContext,
  db: DbExecutor,
  p: SenderPresence,
  input: {
    actor: string;
    scope: EventScope;
    kind: Kind;
    grant?: Action;
    authorize?: () => Promise<void>;
    beforeDispatch?: () => Promise<void>;
  },
) {
  const { scope, kind, actor, grant } = input,
    prior = grant?.receipt ?? undefined;
  const snapshot: Snapshot = {
    ...scope,
    event: kind,
    grant_object_id: prior?.objectId ?? "",
    grant_action_id: prior?.actionId ?? "",
  };
  const reminderAuthority =
    scope.schema === "signudoc-agreement-reminder-v1" || scope.schema === "signudoc-timed-reminder-v1"
      ? await reminderNativeAuthority(c, p, scope, kind) : null;
  if (reminderAuthority) c = reminderAuthority.context;
  const table = eventTable(scope.schema);
  await db.query(
    `insert into ${table}(grant_id,kind,actor,snapshot,template_id,public_template_name)
    values($1,$2,$3,$4,$5,$6) on conflict do nothing`,
    [
      scope.grant_id,
      kind,
      actor,
      snapshot,
      kind === "revoke" ? grant?.template_id : null,
      kind === "revoke"
        ? grant?.public_template_name ?? null
        : newPublicReceiptName(),
    ],
  );
  const a = (await readEvent(db, scope.grant_id, kind, scope.schema))!;
  if (a.actor !== actor || !same(a.snapshot, snapshot)) throw pending();
  if (a.receipt) {
    await proveEvent(c, a, a.receipt, prior);
    return a.receipt;
  }
  if (a.nonce !== null) return reconcileNativeEvent(c, db, a, prior);
  if (!a.template_id) {
    const lookup = () => readNativeTemplateMatches(c, p, templateName(a));
    let found = await lookup();
    if (!found.matches)
      throw new TenantError(
        "not_ready",
        found.detail + ". Check the saved request again.",
        409,
      );
    if (found.matches.length === 0 && !a.template_claimed) {
      await db.query(
        `update ${table} set template_claimed=true where grant_id=$1 and kind=$2`,
        [a.grant_id, kind],
      );
      const resetTemplate = () =>
        db.query(
          `update ${table} set template_claimed=false where grant_id=$1 and kind=$2`,
          [a.grant_id, kind],
        );
      const created = await dispatchChecked(
        db,
        p,
        a.grant_id,
        a.snapshot.schema,
        input.authorize,
        () =>
          withSession(
            c,
            p,
            "createTemplate",
            {
              body: {
                name: templateName(a),
                actions: rules(kind),
                factory: { max_supply: 1 },
                object: { custom: empty(a), metadata: metadata(a) },
                public_access: { custom: Object.keys(nativeSnapshot(a)) },
              },
            },
            { read: false },
          ),
        resetTemplate,
        async () => {
          await input.beforeDispatch?.();
          await reminderAuthority?.reserve("template");
        },
      );
      if (created.kind !== "ok" && created.kind !== "uncertain") {
        await resetTemplate();
        throw new TenantError(
          "not_ready",
          `Dual did not accept the policy template creation (${created.kind}, HTTP ${created.status ?? "unavailable"}, code ${created.code ?? "unavailable"}). Check the saved request before retrying.`,
          409,
        );
      }
      found = await lookup();
    }
    if (!found.matches)
      throw new TenantError(
        "not_ready",
        found.detail + ". Recheck the saved template claim.",
        409,
      );
    if (found.matches.length === 0)
      throw new TenantError(
        "not_ready",
        "The claimed policy template is not visible on Dual yet. Check the saved request again.",
        409,
      );
    const t = found.matches[0];
    if (found.matches.length !== 1 || !t || !templateMatches(t, a, 0, true))
      throw new TenantError(
        "not_ready",
        "The named template differs from the saved policy definition or owner. Check the existing template before retrying.",
        409,
      );
    a.template_id = t.id;
    await db.query(
      `update ${table} set template_id=$3 where grant_id=$1 and kind=$2`,
      [a.grant_id, kind, t.id],
    );
  }
  const action =
    kind === "revoke"
      ? { update: { id: prior!.objectId, data: { custom: nativeSnapshot(a, workspaceNetwork(c.transport.bases)) } } }
      : {
          mint: {
            template_id: a.template_id,
            num: 1,
            data: { custom: nativeSnapshot(a, workspaceNetwork(c.transport.bases)) },
          },
        };
  const credential = sessionCredential(p),
    prepared = await prepareExplicit(c, credential, action, actor);
  await db.query(`update ${table} set nonce=$3 where grant_id=$1 and kind=$2`, [
    a.grant_id,
    kind,
    prepared.nonce,
  ]);
  a.nonce = prepared.nonce;
  const resetNonce = () =>
    db.query(`update ${table} set nonce=null where grant_id=$1 and kind=$2`, [
      a.grant_id,
      kind,
    ]);
  const result = await dispatchChecked(
    db,
    p,
    a.grant_id,
    a.snapshot.schema,
    input.authorize,
    () =>
      callTenantDual(
        "executeAction",
        { credential, body: prepared },
        c.transport,
      ),
    resetNonce,
    async () => {
      await input.beforeDispatch?.();
      await reminderAuthority?.reserve("execute");
    },
  );
  if (result.kind === "ok") {
    try {
      a.action_id = parseExecuted(result.json).actionId;
    } catch {
      /* read by account and committed nonce */
    }
    if (a.action_id)
      await db.query(
        `update ${table} set action_id=$3 where grant_id=$1 and kind=$2`,
        [a.grant_id, kind, a.action_id],
      );
  } else if (result.kind !== "uncertain") {
    // A definite refusal is safe to prepare again. No possibly accepted nonce is cleared.
    await db.query(
      `update ${table} set nonce=null where grant_id=$1 and kind=$2`,
      [a.grant_id, kind],
    );
    throw new TenantError(
      "dual_refused",
      "Dual refused this authorization action. Check the workspace funding and try again.",
      409,
    );
  }
  if (a.action_id && scope.schema === "signudoc-request-form-v1" && kind !== "revoke")
    return reconcileNativeEvent(c, db, a, prior);
  for (const delay of [0, ...c.settleDelaysMs.slice(0, 2)]) {
    if (delay) await c.sleep(delay);
    try {
      return await reconcileNativeEvent(c, db, a, prior);
    } catch {
      /* read-only retry */
    }
  }
  throw pending();
}
