import { createHash } from "node:crypto";
import type { DbExecutor } from "../db/connection.ts";
import {
  proveSender,
  senderPresence,
  sessionCredential,
  withSession,
  type SenderPresence,
} from "../dual-tenant/authority.ts";
import { callTenantDual } from "../dual-tenant/client.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import {
  parseActionLogs,
  parseExecuted,
  parseObjectHistory,
  parsePublicObject,
  parsePublicTemplate,
  type ActionLogRead,
  type TenantTemplateRead,
} from "../dual-tenant/contract.ts";
import { prepareExplicit } from "../dual-tenant/ledger.ts";
import { readNativeTemplateMatches } from "../dual-tenant/native-template-lookup.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { receiptMetadata } from "./public-receipt-name.ts";

// No document bytes, names, email addresses or agreement identifiers are published.
// An unresolved dispatch is durable and blocks removal. Re-entry only reads;
// it never repeats a template POST or an action whose answer was uncertain.
export const RETENTION_SCHEMA = "signudoc-retention-policy-v1";
const DAY = 86_400_000;
const ACTIONS = [
  { access: { type: "private" }, name: "mint" },
  { name: "update" },
];
export type RetentionBinding = {
  workspaceId: string;
  organizationId: string;
  ownerAddress: string;
};
export type NativeRetentionPolicy = {
  schema: typeof RETENTION_SCHEMA;
  organization_id: string;
  workspace_sha256: string;
  revision: number;
  keep_forever: boolean;
  duration_days: number | null;
  effective_at: number;
};
export type NativeRetentionReceipt = RetentionBinding & {
  templateId: string;
  objectId: string;
  actionId: string;
  nonce: number;
  stateHash: string;
  previousStateHash: string | null;
  stateChangeId: string;
  policy: NativeRetentionPolicy;
};
export type NativeRetentionResult =
  | { state: "confirmed"; receipt: NativeRetentionReceipt }
  | { state: "pending"; reason: string };
export type NativeRetentionGate =
  | { allowRemoval: false; reason: string }
  | {
      allowRemoval: true;
      checkedAt: number;
      durationDays: number;
      effectiveAt: number;
      receipt: NativeRetentionReceipt;
    };
type PolicyRow = {
  workspace_id: string;
  organization_id: string;
  owner_address: string;
  template_name: string;
  template_id: string | null;
  template_dispatched: boolean;
  current_receipt: NativeRetentionReceipt | null;
  pending_revision: number | null;
};
type Intent = {
  action: Record<string, unknown>;
  nonce: number;
  policy: NativeRetentionPolicy;
  previousStateHash: string | null;
  objectId: string | null;
};
type WriteRow = {
  intent: Intent;
  action_id: string | null;
  object_id: string | null;
  state: string;
};
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const dataHash = (policy: NativeRetentionPolicy) =>
  `0x${hash(canonicalJson({ custom: policy }))}`;
const bindingHash = (binding: RetentionBinding) =>
  hash(`${RETENTION_SCHEMA}|${binding.organizationId}|${binding.workspaceId}`);
const templateName = (binding: RetentionBinding) =>
  `sd-retention-${bindingHash(binding).slice(0, 32)}`;
const opaqueTemplateName = (binding: RetentionBinding) =>
  `receipt-${hash(`retention-template-name-v1|${binding.organizationId}|${binding.workspaceId}`).slice(0, 32)}`;
const metadata = (binding: RetentionBinding) => ({
  schema: RETENTION_SCHEMA,
  organization_id: binding.organizationId,
  workspace_sha256: bindingHash(binding),
});
function templateMetadata(name: string) {
  return receiptMetadata(name, {
    category: "signudoc-retention",
    name,
    description: "Workspace document retention policy",
  });
}
function blank(binding: RetentionBinding): NativeRetentionPolicy {
  return {
    ...metadata(binding),
    revision: 0,
    keep_forever: true,
    duration_days: null,
    effective_at: 0,
  } as NativeRetentionPolicy;
}
function validPolicy(
  policy: NativeRetentionPolicy,
  binding: RetentionBinding,
): boolean {
  return (
    policy.schema === RETENTION_SCHEMA &&
    policy.organization_id === binding.organizationId &&
    policy.workspace_sha256 === bindingHash(binding) &&
    Number.isSafeInteger(policy.revision) &&
    policy.revision > 0 &&
    Number.isSafeInteger(policy.effective_at) &&
    policy.effective_at >= 0 &&
    (policy.keep_forever === true
      ? policy.duration_days === null
      : policy.keep_forever === false &&
        Number.isSafeInteger(policy.duration_days) &&
        policy.duration_days! >= 1 &&
        policy.duration_days! <= 36500) &&
    equal(Object.keys(policy).sort(), Object.keys(blank(binding)).sort())
  );
}
function checkTemplate(
  read: TenantTemplateRead,
  binding: RetentionBinding,
  minted: number,
  privateView = false,
) {
  const ordered = [...read.rawActions].sort((a, b) =>
    String((a as { name: string }).name).localeCompare(
      String((b as { name: string }).name),
    ),
  );
  return (
    (read.name === templateName(binding) || read.name === opaqueTemplateName(binding)) &&
    read.maxSupply === 1 &&
    read.mintedCount === minted &&
    equal(ordered, ACTIONS) &&
    equal(read.custom, blank(binding)) &&
    Object.entries(templateMetadata(read.name)).every(
      ([key, value]) => read.metadata?.[key] === value,
    ) &&
    (!privateView ||
      (read.owner?.toLowerCase() === binding.ownerAddress.toLowerCase() &&
        equal(
          [...(read.publicCustom ?? [])].sort(),
          Object.keys(blank(binding)).sort(),
        )))
  );
}
async function row(
  database: DbExecutor,
  workspaceId: string,
): Promise<PolicyRow | null> {
  return (
    (
      await database.query<PolicyRow>(
        "select * from dual_retention_native where workspace_id=$1",
        [workspaceId],
      )
    ).rows[0] ?? null
  );
}
function bindingOf(value: PolicyRow): RetentionBinding {
  return {
    workspaceId: value.workspace_id,
    organizationId: value.organization_id,
    ownerAddress: value.owner_address,
  };
}
function sameBinding(a: RetentionBinding, b: RetentionBinding) {
  return (
    a.workspaceId === b.workspaceId &&
    a.organizationId === b.organizationId &&
    a.ownerAddress.toLowerCase() === b.ownerAddress.toLowerCase()
  );
}
async function publicRead(
  context: Pick<TenantContext, "transport">,
  operation:
    | "publicObject"
    | "publicTemplate"
    | "publicObjectHistory"
    | "publicActionLogs",
  params?: { objectId?: string; templateId?: string },
  query?: Record<string, string>,
) {
  const result = await callTenantDual(
    operation,
    {
      credential: { kind: "none" },
      ...(params ? { params } : {}),
      ...(query ? { query } : {}),
    },
    context.transport,
  );
  if (result.kind !== "ok") throw new Error("Dual public read unavailable");
  return result.json;
}
/** Public-only exact readback, also used before activating a cached receipt. */
async function proveCurrent(
  context: Pick<TenantContext, "transport">,
  expected: NativeRetentionReceipt,
): Promise<void> {
  if (!validPolicy(expected.policy, expected))
    throw new Error("Unsupported policy");
  const [objectJson, templateJson, actionJson, historyJson] = await Promise.all(
    [
      publicRead(context, "publicObject", { objectId: expected.objectId }),
      publicRead(context, "publicTemplate", {
        templateId: expected.templateId,
      }),
      publicRead(context, "publicActionLogs", undefined, {
        id: expected.actionId,
        limit: "1",
      }),
      publicRead(
        context,
        "publicObjectHistory",
        { objectId: expected.objectId },
        { limit: "1" },
      ),
    ],
  );
  const object = parsePublicObject(objectJson),
    template = parsePublicTemplate(templateJson);
  const actions = parseActionLogs(actionJson),
    history = parseObjectHistory(historyJson);
  const action = actions[0],
    affected = action?.affected[0],
    latest = history.changes[0];
  const kind = expected.policy.revision === 1 ? "mint" : "update";
  if (
    object.id !== expected.objectId ||
    object.templateId !== expected.templateId ||
    object.owner.toLowerCase() !== expected.ownerAddress.toLowerCase() ||
    object.nonce !== expected.policy.revision ||
    object.stateHash !== expected.stateHash ||
    !equal(object.custom, expected.policy) ||
    template.id !== expected.templateId ||
    !checkTemplate(template, expected, 1) ||
    actions.length !== 1 ||
    !action ||
    action.id !== expected.actionId ||
    action.status !== "completed" ||
    action.name !== kind ||
    action.nonce !== expected.nonce ||
    action.account?.toLowerCase() !== expected.ownerAddress.toLowerCase() ||
    action.dataHash !== dataHash(expected.policy) ||
    action.affected.length !== 1 ||
    !affected ||
    affected.id !== expected.objectId ||
    affected.templateId !== expected.templateId ||
    affected.nextStateHash !== expected.stateHash ||
    affected.stateChangeId !== expected.stateChangeId ||
    (kind === "update" &&
      (action.params.id !== expected.objectId ||
        affected.prevStateHash !== expected.previousStateHash)) ||
    (kind === "mint" &&
      (action.params.templateId !== expected.templateId ||
        action.params.num !== 1)) ||
    !latest ||
    latest.objectId !== expected.objectId ||
    latest.actionId !== expected.actionId ||
    latest.actionName !== kind ||
    latest.currentOwner?.toLowerCase() !==
      expected.ownerAddress.toLowerCase() ||
    latest.nextNonce !== expected.policy.revision ||
    latest.prevNonce !== expected.policy.revision - 1 ||
    latest.nextStateHash !== expected.stateHash ||
    latest.id !== expected.stateChangeId ||
    (kind === "update" && latest.prevStateHash !== expected.previousStateHash)
  )
    throw new Error("Dual policy readback mismatch");
}
/**
 * Sweeper integration. Pass the independently resolved workspace binding and
 * exact cached receipt. A true result permits evaluation of completedAt + days;
 * it never itself removes anything. Read immediately before removal, never cache
 * this authorization. A provider change after this read is a TOCTOU limit: Dual
 * has no atomic lease spanning the caller's local file deletion.
 */
export async function readNativeRetentionGate(
  context: Pick<TenantContext, "transport" | "now"> & { database: DbExecutor },
  binding: RetentionBinding,
  expected: NativeRetentionReceipt | null,
): Promise<NativeRetentionGate> {
  try {
    const stored = await row(context.database, binding.workspaceId);
    if (
      !stored ||
      stored.pending_revision !== null ||
      !stored.current_receipt ||
      !expected ||
      !sameBinding(binding, bindingOf(stored)) ||
      !sameBinding(binding, expected) ||
      !equal(stored.current_receipt, expected)
    )
      return {
        allowRemoval: false,
        reason: "absent, pending, or changed policy",
      };
    await proveCurrent(context, expected);
    // A concurrent owner update must also keep the sweeper closed.
    const latest = await row(context.database, binding.workspaceId);
    if (
      !latest ||
      latest.pending_revision !== null ||
      !equal(latest.current_receipt, expected)
    )
      return { allowRemoval: false, reason: "policy changed during readback" };
    if (
      expected.policy.keep_forever ||
      expected.policy.effective_at > context.now()
    )
      return {
        allowRemoval: false,
        reason: "keep forever or policy not yet effective",
      };
    return {
      allowRemoval: true,
      checkedAt: context.now(),
      durationDays: expected.policy.duration_days!,
      effectiveAt: expected.policy.effective_at,
      receipt: expected,
    };
  } catch {
    return {
      allowRemoval: false,
      reason: "Dual policy unavailable or mismatched",
    };
  }
}
/** Exact cached pin for display/gate input; this read alone NEVER authorizes deletion. */
export async function readNativeRetentionReceipt(
  database: DbExecutor,
  workspaceId: string,
) {
  return (await row(database, workspaceId))?.current_receipt ?? null;
}
async function reconcile(
  context: TenantContext,
  database: DbExecutor,
  stored: PolicyRow,
): Promise<NativeRetentionResult> {
  if (stored.pending_revision === null || !stored.template_id) {
    if (!stored.current_receipt)
      return { state: "pending", reason: "No confirmed native policy" };
    try {
      await proveCurrent(context, stored.current_receipt);
      return { state: "confirmed", receipt: stored.current_receipt };
    } catch {
      return {
        state: "pending",
        reason: "Current policy no longer matches fresh Dual readback",
      };
    }
  }
  const write = (
    await database.query<WriteRow>(
      "select * from dual_retention_native_writes where workspace_id=$1 and revision=$2",
      [stored.workspace_id, stored.pending_revision],
    )
  ).rows[0];
  if (!write)
    return {
      state: "pending",
      reason: "Intent unavailable; no dispatch permitted",
    };
  try {
    let action: ActionLogRead | undefined;
    if (write.action_id)
      action = parseActionLogs(
        await publicRead(context, "publicActionLogs", undefined, {
          id: write.action_id,
          limit: "1",
        }),
      )[0];
    else {
      const matches = parseActionLogs(
        await publicRead(context, "publicActionLogs", undefined, {
          account: stored.owner_address,
          limit: "25",
          order: "desc",
        }),
      ).filter((a) => a.nonce === write.intent.nonce);
      if (matches.length !== 1)
        return {
          state: "pending",
          reason: "Action not uniquely visible; read again, never resend",
        };
      action = matches[0];
    }
    const affected = action?.affected[0];
    if (
      !action ||
      !affected?.nextStateHash ||
      !affected.stateChangeId ||
      !affected.templateId ||
      action.affected.length !== 1 ||
      action.status !== "completed" ||
      action.account?.toLowerCase() !== stored.owner_address.toLowerCase() ||
      action.nonce !== write.intent.nonce ||
      action.dataHash !== dataHash(write.intent.policy) ||
      (write.intent.objectId !== null &&
        affected.id !== write.intent.objectId) ||
      affected.templateId !== stored.template_id
    )
      return {
        state: "pending",
        reason: "Action absent or differs from recorded intent",
      };
    const receipt: NativeRetentionReceipt = {
      ...bindingOf(stored),
      templateId: stored.template_id,
      objectId: affected.id,
      actionId: action.id,
      nonce: write.intent.nonce,
      stateHash: affected.nextStateHash,
      previousStateHash: write.intent.previousStateHash,
      stateChangeId: affected.stateChangeId,
      policy: write.intent.policy,
    };
    await proveCurrent(context, receipt);
    await database.query("begin");
    try {
      await database.query(
        "update dual_retention_native_writes set state='confirmed',action_id=$3,object_id=$4,updated_at=$5 where workspace_id=$1 and revision=$2",
        [
          stored.workspace_id,
          stored.pending_revision,
          receipt.actionId,
          receipt.objectId,
          context.now(),
        ],
      );
      await database.query(
        "update dual_retention_native set current_receipt=$2,pending_revision=null,updated_at=$3 where workspace_id=$1",
        [stored.workspace_id, JSON.stringify(receipt), context.now()],
      );
      await database.query("commit");
    } catch (error) {
      await database.query("rollback");
      throw error;
    }
    return { state: "confirmed", receipt };
  } catch {
    return {
      state: "pending",
      reason: "Readback unavailable or mismatched; nothing resent",
    };
  }
}
/** Read-only provider reconciliation; only local journal confirmation may change. */
export async function reconcileNativeRetention(
  context: TenantContext,
  workspaceId: string,
): Promise<NativeRetentionResult> {
  const client = await context.database.connect();
  const lock = `retention-native:${workspaceId}`;
  try {
    if (
      !(
        await client.query<{ locked: boolean }>(
          "select pg_try_advisory_lock(hashtextextended($1,0)) as locked",
          [lock],
        )
      ).rows[0]?.locked
    )
      return { state: "pending", reason: "Policy operation in progress" };
    const stored = await row(client, workspaceId);
    return stored
      ? await reconcile(context, client, stored)
      : { state: "pending", reason: "No native policy" };
  } finally {
    await client.query("select pg_advisory_unlock(hashtextextended($1,0))", [
      lock,
    ]);
    client.release();
  }
}
/**
 * Accepts the existing workspace cookie or the server-verified grant owner.
 * expectedRevision is 0 initially.
 * Repeating a completed request cannot create a second revision; stale revisions
 * are rejected. Pending calls reconcile only, ignoring newly requested values.
 */
export async function setNativeRetentionPolicy(
  context: TenantContext,
  owner: string | null | SenderPresence,
  input: {
    confirm: boolean;
    expectedRevision: number;
    durationDays: number | null;
    effectiveAt: number;
  },
): Promise<NativeRetentionResult> {
  if (
    input.confirm !== true ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    !Number.isSafeInteger(input.effectiveAt) ||
    input.effectiveAt < 0 ||
    (input.durationDays !== null &&
      (!Number.isSafeInteger(input.durationDays) ||
        input.durationDays < 1 ||
        input.durationDays > 36500))
  )
    throw new Error("Invalid retention policy");
  const presence = owner !== null && typeof owner === "object" ? owner : await senderPresence(context, owner),
    proved = await proveSender(context, presence);
  if (proved.roleName !== "owner") throw new Error("Owner role required");
  const binding: RetentionBinding = {
    workspaceId: presence.workspace.id,
    organizationId: proved.organizationId,
    ownerAddress: proved.address,
  };
  const client = await context.database.connect(),
    lock = `retention-native:${binding.workspaceId}`;
  try {
    if (
      !(
        await client.query<{ locked: boolean }>(
          "select pg_try_advisory_lock(hashtextextended($1,0)) as locked",
          [lock],
        )
      ).rows[0]?.locked
    )
      return { state: "pending", reason: "Policy operation in progress" };
    await client.query(
      "insert into dual_retention_native(workspace_id,organization_id,owner_address,template_name,created_at,updated_at) values($1,$2,$3,$4,$5,$5) on conflict do nothing",
      [
        binding.workspaceId,
        binding.organizationId,
        binding.ownerAddress,
        opaqueTemplateName(binding),
        context.now(),
      ],
    );
    let stored = (await row(client, binding.workspaceId))!;
    if (!sameBinding(binding, bindingOf(stored)))
      throw new Error("Workspace binding changed");
    if (stored.pending_revision !== null)
      return reconcile(context, client, stored);
    if (
      (stored.current_receipt?.policy.revision ?? 0) !== input.expectedRevision
    )
      throw new Error("Stale retention policy revision");
    const templateLookup = () =>
      readNativeTemplateMatches(context, presence, stored.template_name);
    if (!stored.template_id) {
      let result = await templateLookup();
      if (result.matches === null) {
        return { state: "pending", reason: result.detail };
      }
      let found = result.matches;
      if (found.length === 0 && !stored.template_dispatched) {
        await client.query(
          "update dual_retention_native set template_dispatched=true,updated_at=$2 where workspace_id=$1",
          [binding.workspaceId, context.now()],
        );
        const definition = {
          actions: ACTIONS,
          factory: { max_supply: 1 },
          name: stored.template_name,
          object: {
            custom: blank(binding),
            metadata: templateMetadata(stored.template_name),
          },
          public_access: { custom: Object.keys(blank(binding)) },
        };
        // Exactly one POST; even a refused/uncertain result is reconciled by name.
        const created = await withSession(
          context,
          presence,
          "createTemplate",
          { body: definition },
          { read: false },
        );
        result = await templateLookup();
        if (result.matches === null) {
          return {
            state: "pending",
            reason: `Template dispatch awaits readback (${created.kind}, HTTP ${created.status ?? "none"}). ${result.detail}`,
          };
        }
        found = result.matches;
      }
      if (found.length !== 1 || !checkTemplate(found[0]!, binding, 0, true))
        return {
          state: "pending",
          reason: "Template absent or mismatched; nothing recreated",
        };
      await client.query(
        "update dual_retention_native set template_id=$2,updated_at=$3 where workspace_id=$1",
        [binding.workspaceId, found[0]!.id, context.now()],
      );
      stored = (await row(client, binding.workspaceId))!;
    }
    if (stored.current_receipt)
      await proveCurrent(context, stored.current_receipt);
    const policy: NativeRetentionPolicy = {
      ...blank(binding),
      revision: input.expectedRevision + 1,
      keep_forever: input.durationDays === null,
      duration_days: input.durationDays,
      effective_at: input.effectiveAt,
    };
    const objectId = stored.current_receipt?.objectId ?? null;
    const action: Record<string, unknown> = objectId
      ? { update: { id: objectId, data: { custom: policy } } }
      : {
          mint: {
            template_id: stored.template_id,
            num: 1,
            data: { custom: policy },
          },
        };
    const credential = sessionCredential(presence);
    const prepared = await prepareExplicit(
      context,
      credential,
      action,
      binding.ownerAddress,
    );
    const intent: Intent = {
      ...prepared,
      policy,
      objectId,
      previousStateHash: stored.current_receipt?.stateHash ?? null,
    };
    await client.query("begin");
    try {
      await client.query(
        "insert into dual_retention_native_writes(workspace_id,revision,intent,state,created_at,updated_at) values($1,$2,$3,'intent',$4,$4)",
        [
          binding.workspaceId,
          policy.revision,
          JSON.stringify(intent),
          context.now(),
        ],
      );
      await client.query(
        "update dual_retention_native set pending_revision=$2,updated_at=$3 where workspace_id=$1",
        [binding.workspaceId, policy.revision, context.now()],
      );
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
    const executed = await callTenantDual(
      "executeAction",
      { credential, body: { action: prepared.action, nonce: prepared.nonce } },
      context.transport,
    );
    if (executed.kind === "ok") {
      try {
        const result = parseExecuted(executed.json);
        await client.query(
          "update dual_retention_native_writes set action_id=$3,state='pending',updated_at=$4 where workspace_id=$1 and revision=$2",
          [
            binding.workspaceId,
            policy.revision,
            result.actionId,
            context.now(),
          ],
        );
      } catch {
        /* committed intent remains pending */
      }
    }
    stored = (await row(client, binding.workspaceId))!;
    let result = await reconcile(context, client, stored);
    for (const delay of context.settleDelaysMs.slice(0, 3)) {
      if (result.state === "confirmed") break;
      await context.sleep(delay);
      result = await reconcile(context, client, stored);
    }
    return result;
  } finally {
    await client.query("select pg_advisory_unlock(hashtextextended($1,0))", [
      lock,
    ]);
    client.release();
  }
}
/** Use only after a fresh gate allows evaluation; never accepts pending/local-only policy. */
export function nativeRetentionDue(
  gate: NativeRetentionGate,
  completedAtMs: number,
  nowMs: number,
): boolean {
  return (
    gate.allowRemoval &&
    Number.isSafeInteger(completedAtMs) &&
    completedAtMs >= 0 &&
    Number.isSafeInteger(nowMs) &&
    nowMs >= gate.effectiveAt &&
    nowMs - gate.checkedAt >= 0 &&
    nowMs - gate.checkedAt <= 5000 &&
    completedAtMs + gate.durationDays * DAY <= nowMs
  );
}

/**
 * Call inside the caller's existing archive transaction, using that transaction's
 * executor. The transaction holds this workspace against owner policy dispatch
 * until commit/rollback. Then read the fresh gate with the same executor,
 * immediately before committing the durable archive state. External Dual
 * Console updates cannot be made atomic with the local commit.
 */
export async function lockWorkspaceNativeRetention(
  database: DbExecutor,
  workspaceId: string,
): Promise<boolean> {
  return (
    (
      await database.query<{ locked: boolean }>(
        "select pg_try_advisory_xact_lock(hashtextextended($1,0)) as locked",
        [`retention-native:${workspaceId}`],
      )
    ).rows[0]?.locked === true
  );
}
