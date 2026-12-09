import { predecessorOf } from "../dual-contracts/successor-pointer.ts";
import { frozenAssurance } from "./assurance.ts";
import { frozenCorrectionOf } from "./correction-pointer.ts";
import type { DualOutcome } from "../dual-workspace/client.ts";
import { receiptMetadata } from "../dual-workspace/public-receipt-name.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  callTenantDual,
  type TenantCallInput,
  type TenantCredential,
} from "./client.ts";
import type { TenantContext } from "./context.ts";
import {
  parseActionLogs,
  parseNonce,
  parseObjectHistory,
  parsePrepared,
  parsePublicObject,
  parsePublicTemplate,
  type ActionLogRead,
  type ObjectHistoryRead,
  type TenantTemplateRead,
} from "./contract.ts";
import {
  frozenRoutingOf,
  routingPlanOf,
  isOwnerRulePolicy,
  OWNER_RULE_TEMPLATE_ACTIONS,
  TENANT_SNAPSHOT_KEYS,
  TENANT_STAGES,
  TENANT_V2_POLICY,
  TENANT_V2_SNAPSHOT_KEYS,
  TenantError,
  tenantPolicyOf,
  type AnyTenantStage,
  type StageSnapshot,
  type TenantPolicy,
} from "./protocol.ts";
import {
  isPlainObject,
  sameAddress,
  sameHash,
  sha256Hex,
  tenantCustomDifferences,
  tenantDataHash,
} from "./snapshot.ts";
import {
  isPrivateFingerprintMode,
  type TenantNativeMode,
} from "./private-fingerprint.ts";

// What is written, and how it is read back. Every check here is exact: a
// record counts only when Dual shows, on the public routes and read afresh,
// this agreement's object, made from this agreement's template, owned by the
// sender's own custodial account, holding exactly the stage's snapshot,
// written by the named action, taken by that account at the named action
// number, committing to the snapshot's digest, continuing from the stage
// before, and in exactly the state that action left it in. Anything missing,
// extra, stale or different is a problem, and a problem holds everything
// back.
//
// An agreement's policy (protocol.ts) decides its template. Under
// owner-update-v1 the template's update has no access setting of its own, so
// Dual's default owner rule applies (the object's current owner, or a permit
// that owner granted). A permit is one more change in the object's public
// history, so for those agreements every read-back also holds the template
// to the owner rule exactly, the object's nonce to one per write, and the
// object's whole public history to exactly the writes this app made.

// The legacy template's actions, as the release before made them.
const TEMPLATE_ACTIONS = [
  { access: "private", name: "mint" },
  { access: "private", name: "update" },
] as const;

/** The template's object metadata, as the app asks for it. */
function templateMetadata(
  businessRef: string,
  nativeMode: TenantNativeMode,
  templateName: string,
): Record<string, string> {
  if (isPrivateFingerprintMode(nativeMode)) {
    return {
      name: "Receipt",
    };
  }
  return receiptMetadata(templateName, {
    category: "signudoc-agreement",
    description:
      "One agreement's signing record, kept by SignuDoc: digests and Dual identifiers only. No names, email addresses or document contents.",
    name: `SignuDoc agreement ${businessRef}`,
  });
}

/** The snapshot keys a policy's template starts empty and publishes. */
function snapshotKeysFor(policy: TenantPolicy, manifest?: Uint8Array | null, nativeMode: TenantNativeMode = "legacy"): readonly string[] {
  if (isPrivateFingerprintMode(nativeMode)) return ["fingerprint"];
  const mixed = manifest && routingPlanOf(frozenRoutingOf(manifest) ?? "") !== undefined;
  return policy === TENANT_V2_POLICY
    ? [
        ...TENANT_V2_SNAPSHOT_KEYS,
        ...(mixed ? ["routing_plan"] : []),
        ...(manifest && frozenCorrectionOf(manifest) ? ["correction"] : []),
        ...(manifest && predecessorOf(manifest) ? ["predecessor"] : []),
        ...(manifest && frozenAssurance(manifest) ? ["signer_assurance"] : []),
      ]
    : TENANT_SNAPSHOT_KEYS;
}

function emptyCustomFor(policy: TenantPolicy, manifest?: Uint8Array | null, nativeMode: TenantNativeMode = "legacy"): Record<string, string> {
  return Object.fromEntries(snapshotKeysFor(policy, manifest, nativeMode).map((key) => [key, ""]));
}

/** What the app creates in the sender's organization for one agreement. */
export function templateDefinition(input: {
  businessRef: string;
  manifest?: Uint8Array | null;
  nativeMode?: TenantNativeMode;
  policy: string;
  recordVersion?: number | null;
  signerCount?: number | null;
  templateName: string;
}): Record<string, unknown> {
  const policy = tenantPolicyOf(input);
  const nativeMode = input.nativeMode ?? "legacy";

  return {
    actions: isOwnerRulePolicy(policy)
      ? (JSON.parse(JSON.stringify(OWNER_RULE_TEMPLATE_ACTIONS)) as unknown[])
      : TEMPLATE_ACTIONS.map((action) => ({
          access: { type: action.access },
          name: action.name,
        })),
    factory: { max_supply: 1 },
    name: input.templateName,
    object: {
      custom: emptyCustomFor(policy, input.manifest, nativeMode),
      metadata: templateMetadata(input.businessRef, nativeMode, input.templateName),
    },
    public_access: { custom: [...snapshotKeysFor(policy, input.manifest, nativeMode)] },
  };
}

function sortedActions(read: TenantTemplateRead) {
  return [...read.actions]
    .map((action) => ({ access: action.access, name: action.name }))
    .sort((left, right) => (left.name < right.name ? -1 : 1));
}

/** The actions exactly as Dual stated them, every key, in name order. */
function sortedRawActions(read: TenantTemplateRead): unknown[] {
  const nameOf = (action: unknown) =>
    isPlainObject(action) && typeof action.name === "string" ? action.name : "";

  return [...read.rawActions].sort((left, right) =>
    nameOf(left) < nameOf(right) ? -1 : nameOf(left) > nameOf(right) ? 1 : 0,
  );
}

function isOwnerRuleShape(read: TenantTemplateRead): boolean {
  return (
    canonicalJson(sortedRawActions(read)) ===
    canonicalJson(OWNER_RULE_TEMPLATE_ACTIONS)
  );
}

/**
 * Everything wrong with a template as read back, against what the app
 * created. `owner` is checked whenever Dual states it; the organization is
 * proved by the read itself, made with a token scoped to it ("another
 * organization's identifier ... simply reads as missing").
 *
 * Under owner-update-v1 and v2 the actions are compared exactly as Dual
 * states them (a private mint and an update with no access, editor, alias,
 * validators or anything else; no other action), the metadata the app sent
 * whenever Dual states metadata, and the template must be fresh: nothing
 * made from it yet. A v2 template starts with, and publishes, exactly the v2
 * snapshot's eleven keys.
 */
export function templateProblems(
  read: TenantTemplateRead,
  expected: {
    businessRef: string;
    manifest?: Uint8Array | null;
    nativeMode?: TenantNativeMode;
    id: string;
    name: string;
    owner: string;
    policy: TenantPolicy;
  },
  { publicView }: { publicView: boolean },
): string[] {
  const problems: string[] = [];
  const ownerRule = isOwnerRulePolicy(expected.policy);
  const nativeMode = expected.nativeMode ?? "legacy";

  if (read.id !== expected.id) {
    problems.push("it is a different template");
  }

  if (read.name !== expected.name) {
    problems.push("its name is not this agreement's");
  }

  if (!publicView && read.owner !== null && !sameAddress(read.owner, expected.owner)) {
    problems.push("it was not created by the sender's own account");
  }

  if (read.maxSupply !== 1) {
    problems.push("it does not allow exactly one object");
  }

  if (ownerRule) {
    if (read.mintedCount !== null && read.mintedCount !== 0) {
      problems.push("an object was already made from it");
    }

    if (!isOwnerRuleShape(read)) {
      problems.push(
        "its actions are not exactly a private mint and an update under Dual's owner rule",
      );
    }

    // Every field the app sent, as sent (anything Dual adds is in the digest).
    const metadata = read.metadata;

    if (
      metadata !== null &&
      Object.entries(templateMetadata(expected.businessRef, nativeMode, expected.name)).some(
        ([key, value]) => metadata[key] !== value,
      )
    ) {
      problems.push("its metadata is not this agreement's");
    }
  } else {
    if (read.mintedCount !== null && read.mintedCount > 1) {
      problems.push("more than one object was made from it");
    }

    if (canonicalJson(sortedActions(read)) !== canonicalJson(TEMPLATE_ACTIONS)) {
      problems.push("its actions are not exactly mint and update, both private");
    }
  }

  if (!publicView) {
    if (
      canonicalJson(read.custom) !==
      canonicalJson(emptyCustomFor(expected.policy, expected.manifest, nativeMode))
    ) {
      problems.push("its starting custom data is not the empty snapshot");
    }

    if (
      canonicalJson([...(read.publicCustom ?? [])].sort()) !==
      canonicalJson([...snapshotKeysFor(expected.policy, expected.manifest, nativeMode)].sort())
    ) {
      problems.push("it does not publish exactly the snapshot's fields");
    }
  }

  return problems;
}

/**
 * owner-update-v1, at every stage after the mint: the public template is
 * still exactly the owner rule, for one object, and that one made.
 */
export function ownerRuleTemplateProblems(
  read: TenantTemplateRead,
  templateId: string,
): string[] {
  const problems: string[] = [];

  if (read.id !== templateId) {
    problems.push("it is a different template");
  }

  if (read.maxSupply !== 1 || read.mintedCount !== 1) {
    problems.push("it does not allow exactly one object, already made");
  }

  if (!isOwnerRuleShape(read)) {
    problems.push(
      "its actions are not exactly a private mint and an update under Dual's owner rule",
    );
  }

  return problems;
}

/**
 * The template's digest, pinned once it has read back exactly. A legacy
 * agreement's is computed exactly as the release before computed it. An
 * owner-update-v1 or v2 digest names its policy and covers the actions
 * exactly as Dual stated them, and the metadata.
 */
export function templateDigest(
  read: TenantTemplateRead,
  policy: TenantPolicy,
): string {
  if (isOwnerRulePolicy(policy)) {
    return sha256Hex(
      canonicalJson({
        actions: sortedRawActions(read),
        custom: read.custom,
        id: read.id,
        max_supply: read.maxSupply,
        metadata: read.metadata,
        name: read.name,
        owner: read.owner?.toLowerCase() ?? null,
        policy,
        public_custom: [...(read.publicCustom ?? [])].sort(),
      }),
    );
  }

  return sha256Hex(
    canonicalJson({
      actions: sortedActions(read),
      custom: read.custom,
      id: read.id,
      max_supply: read.maxSupply,
      name: read.name,
      owner: read.owner?.toLowerCase() ?? null,
      public_custom: [...(read.publicCustom ?? [])].sort(),
    }),
  );
}

// ---------------------------------------------------------------- reads

export type PublicRead<T> =
  | { data: T; state: "ok" }
  | { reason: string; state: "missing" | "unreadable" };

async function publicRead<T>(
  context: TenantContext,
  name:
    | "publicActionLogs"
    | "publicObject"
    | "publicObjectHistory"
    | "publicTemplate"
    | "readNonce",
  input: Omit<TenantCallInput, "credential">,
  parse: (json: unknown) => T,
  what: string,
): Promise<PublicRead<T>> {
  const outcome = await callTenantDual(
    name,
    { ...input, credential: { kind: "none" } },
    context.transport,
  );

  if (outcome.kind === "ok") {
    try {
      return { data: parse(outcome.json), state: "ok" };
    } catch {
      return {
        reason: `Dual answered with ${what} this app does not recognise`,
        state: "unreadable",
      };
    }
  }

  if (outcome.kind === "refused" && outcome.status === 404) {
    return { reason: `Dual has no such ${what}`, state: "missing" };
  }

  return {
    reason: `${what} could not be read (${outcome.kind}${outcome.status ? ` ${String(outcome.status)}` : ""})`,
    state: "unreadable",
  };
}

export function readPublicObject(context: TenantContext, objectId: string) {
  return publicRead(
    context,
    "publicObject",
    { params: { objectId } },
    parsePublicObject,
    "object",
  );
}

export function readPublicTemplate(context: TenantContext, templateId: string) {
  return publicRead(
    context,
    "publicTemplate",
    { params: { templateId } },
    parsePublicTemplate,
    "template",
  );
}

export function readActionLog(context: TenantContext, actionId: string) {
  return publicRead(
    context,
    "publicActionLogs",
    { query: { id: actionId, limit: "1" } },
    parseActionLogs,
    "action log",
  );
}

export function readAccountNonce(context: TenantContext, address: string) {
  return publicRead(
    context,
    "readNonce",
    { query: { address } },
    parseNonce,
    "action number",
  );
}

/** One more than an agreement ever writes, so a change beyond its four shows. */
export const HISTORY_LIMIT = TENANT_STAGES.length + 1;

/** The same for an agreement of `stageCount` stages (owner-update-v2: N + 2). */
export function historyLimitFor(stageCount: number): number {
  return stageCount + 1;
}

/** The object's public history, newest first, at most `limit` rows. */
export function readObjectHistory(
  context: TenantContext,
  objectId: string,
  limit: number = HISTORY_LIMIT,
) {
  return publicRead(
    context,
    "publicObjectHistory",
    { params: { objectId }, query: { limit: String(limit) } },
    parseObjectHistory,
    "object history",
  );
}

// ---------------------------------------------------------------- history

/** One change an owner-update-v1 object's history must show: a write this app made. */
export type HistoryRow = {
  actionId: string;
  name: "mint" | "update";
  nextStateHash: string | null;
  prevStateHash: string | null;
  stateChangeId: string | null;
};

/** No state before a mint: absent, empty, or an all-zero hash. */
function noState(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "string" && /^(?:0x)?0*$/i.test(value))
  );
}

/**
 * owner-update-v1: everything wrong with an object's public history against
 * the writes it must be, exactly and only. Taken in nonce order (not Dual's
 * listing order), change n must take the object from nonce n-1 to n, be the
 * nth write (its action, mint then updates, and its state change id) on this
 * object, leave the object with the sender's account, and go from and to the
 * states that write recorded, each continuing from the one before. A permit,
 * a grant or a transfer is one more change, so more rows than writes, or a
 * cursor to more, is a problem. Fewer rows, each of them right, is Dual not
 * having listed the latest yet: `lagging`, never a pass. The same rule the
 * browser verifier applies (public/verify/tenant/record-check.js).
 */
export function historyProblems(
  history: ObjectHistoryRead,
  expected: { objectId: string; owner: string; rows: readonly HistoryRow[] },
): { lagging: boolean; problems: string[] } {
  const problems: string[] = [];
  const { changes } = history;
  const order = (nonce: number | null) => nonce ?? Number.MAX_SAFE_INTEGER;
  const ordered = [...changes].sort(
    (left, right) => order(left.nextNonce) - order(right.nextNonce),
  );

  if (history.more) {
    problems.push("Dual has more history for the object than it listed");
  }

  if (changes.length > expected.rows.length) {
    problems.push(
      `Dual lists ${String(changes.length)} changes to the object, not the ${String(expected.rows.length)} recorded`,
    );
  }

  ordered.slice(0, expected.rows.length).forEach((change, index) => {
    const row = expected.rows[index]!;
    const at = `change ${String(index + 1)}`;
    // A mint's previous nonce is 0, however Dual spells "none".
    const prevNonce = change.prevNonce ?? (index === 0 ? 0 : null);

    if (change.nextNonce !== index + 1 || prevNonce !== index) {
      problems.push(
        `${at} does not take the object from nonce ${String(index)} to ${String(index + 1)}`,
      );
    }

    if (change.objectId !== expected.objectId) {
      problems.push(`${at} is to another object`);
    }

    if (change.actionId !== row.actionId || change.actionName !== row.name) {
      problems.push(`${at} is not the recorded ${row.name}`);
    }

    if (change.id === null || change.id !== row.stateChangeId) {
      problems.push(`${at} is not the recorded state change`);
    }

    if (!sameAddress(change.currentOwner, expected.owner)) {
      problems.push(`${at} leaves the object with a different account`);
    }

    const from =
      index === 0
        ? noState(change.prevStateHash) && noState(row.prevStateHash)
        : sameHash(change.prevStateHash, row.prevStateHash) &&
          sameHash(change.prevStateHash, ordered[index - 1]!.nextStateHash);

    if (!from || !sameHash(change.nextStateHash, row.nextStateHash)) {
      problems.push(`${at} does not go from and to the recorded states`);
    }
  });

  return {
    lagging: problems.length === 0 && changes.length < expected.rows.length,
    problems,
  };
}

// ---------------------------------------------------------------- writing

export type ActionRequest = Record<string, unknown>;

export function mintAction(input: {
  snapshot: StageSnapshot;
  templateId: string;
}): ActionRequest {
  return {
    mint: {
      data: { custom: input.snapshot },
      num: 1,
      template_id: input.templateId,
    },
  };
}

export function updateAction(input: {
  objectId: string;
  snapshot: StageSnapshot;
}): ActionRequest {
  return { update: { data: { custom: input.snapshot }, id: input.objectId } };
}

/**
 * The action as Dual prepared it, and the action number to send it at, made
 * explicit. Dual's own prepare must echo exactly the action asked for (every
 * key and value, compared key-sorted), and the number it gives the
 * credential's wallet must be the sender account's public number right now:
 * otherwise the credential does not act as that account, or something else
 * is moving it, and nothing is sent.
 *
 * What is executed is the action Dual returned, as the SDK asks ("send this
 * action, not the one you prepared"): the same content, in Dual's own
 * serialization rather than this app's key order. The digest Dual commits
 * to (data_hash) is over key-sorted data either way, as the mint's
 * read-back shows.
 */
export async function prepareExplicit(
  context: TenantContext,
  credential: TenantCredential,
  action: ActionRequest,
  owner: string,
): Promise<{ action: ActionRequest; nonce: number }> {
  const prepared: DualOutcome = await callTenantDual(
    "prepareAction",
    { body: { action }, credential },
    context.transport,
  );

  if (prepared.kind !== "ok") {
    throw new TenantError(
      prepared.kind === "unauthenticated" || prepared.kind === "refused"
        ? "authority_unavailable"
        : "dual_unavailable",
      `Dual would not prepare the action (${prepared.kind}${prepared.status ? ` ${String(prepared.status)}` : ""}). Nothing was sent.`,
      prepared.kind === "unauthenticated" || prepared.kind === "refused"
        ? 409
        : 503,
    );
  }

  const { action: echoed, nonce } = parsePrepared(prepared.json);

  if (canonicalJson(echoed) !== canonicalJson(action)) {
    throw new TenantError(
      "mismatch",
      "Dual prepared a different action from the one asked for. Nothing was sent.",
      409,
    );
  }

  const read = await readAccountNonce(context, owner);

  if (read.state !== "ok") {
    throw new TenantError(
      "dual_unavailable",
      `The sender account's action number could not be read (${read.reason}). Nothing was sent.`,
      503,
    );
  }

  if (read.data !== nonce) {
    throw new TenantError(
      "mismatch",
      "The credential's action number is not the sender account's. Nothing was sent.",
      409,
    );
  }

  return { action: echoed, nonce };
}

// ---------------------------------------------------------------- reading back

export type StageExpectation = {
  actionId: string;
  nonce: number | null;
  objectId: string;
  organizationId: string;
  owner: string;
  /**
   * owner-update-v1 and v2: the writes confirmed before this one, oldest
   * first. The template is then held to the owner rule, the object's nonce to
   * one per write, and its whole public history to exactly those writes and
   * this one, read up to `historyLimit` rows (one more than the agreement
   * ever writes; HISTORY_LIMIT when not given). Absent or null (legacy):
   * neither is read.
   */
  ownerRule?: {
    confirmed: readonly HistoryRow[];
    historyLimit?: number;
  } | null;
  /** next_state_hash of the stage before, for every stage after the mint. */
  previousNextStateHash: string | null;
  snapshot: StageSnapshot;
  stage: AnyTenantStage;
  templateId: string;
};

export type StageReadback =
  | { facts: Record<string, unknown>; state: "confirmed" }
  | { problems: string[]; state: "mismatch" | "pending" | "unreadable" };

/**
 * A hash Dual actually states, by sameHash's own rule: a string with
 * something left after any 0x. Null, "" and a bare "0x" state nothing.
 */
function statedHash(value: unknown): boolean {
  return sameHash(value, value);
}

/** Everything wrong with an action log entry for a stage. */
export function actionProblems(
  entry: ActionLogRead,
  expected: StageExpectation,
): string[] {
  const problems: string[] = [];
  const mint = expected.stage === "issued";

  if (entry.id !== expected.actionId) {
    problems.push("the entry is a different action");
  }

  if (!sameAddress(entry.account, expected.owner)) {
    problems.push("the action was not taken by the sender's own account");
  }

  if (entry.name !== (mint ? "mint" : "update")) {
    problems.push(`the action is not ${mint ? "a mint" : "an update"}`);
  }

  if (entry.nonce === null) {
    problems.push("the action's number is not stated");
  } else if (expected.nonce !== null && entry.nonce !== expected.nonce) {
    problems.push("the action's number is not the one it was sent with");
  }

  if (!sameHash(entry.dataHash, tenantDataHash(expected.snapshot))) {
    problems.push("its data_hash is not the digest of this stage's snapshot");
  }

  if (mint) {
    if (
      entry.params.templateId !== null &&
      entry.params.templateId !== expected.templateId
    ) {
      problems.push("the mint names a different template");
    }

    if (entry.params.num !== null && entry.params.num !== 1) {
      problems.push("the mint made more than one object");
    }

    if (entry.params.to !== null && !sameAddress(entry.params.to, expected.owner)) {
      problems.push("the mint went to a different owner");
    }
  } else if (entry.params.id !== null && entry.params.id !== expected.objectId) {
    problems.push("the update names a different object");
  }

  const [object] = entry.affected;

  if (entry.affected.length !== 1 || !object) {
    problems.push("the action does not affect exactly one object");
  } else {
    if (object.id !== expected.objectId) {
      problems.push("the affected object is not this agreement's");
    }

    if (object.templateId !== null && object.templateId !== expected.templateId) {
      problems.push("the affected object is from a different template");
    }

    if (!object.stateChangeId) {
      problems.push("state_change_id is missing");
    }

    if (!object.nextStateHash) {
      problems.push("next_state_hash is missing");
    }

    if (!mint) {
      if (!object.prevStateHash) {
        problems.push("prev_state_hash is missing");
      } else if (object.prevStateHash === object.nextStateHash) {
        problems.push("prev_state_hash equals next_state_hash");
      } else if (
        expected.previousNextStateHash &&
        object.prevStateHash !== expected.previousNextStateHash
      ) {
        problems.push("the update does not continue from the stage before");
      }
    }
  }

  return problems;
}

/**
 * Reads one stage back from the public routes, afresh: the object, its
 * template and the action's log. Confirmed only when all of it matches, the
 * action is settled ("completed"), and the object's state_hash is the
 * action's next_state_hash for it; pending while Dual has accepted it and
 * not settled it yet. Never sends anything.
 */
export async function readBackStage(
  context: TenantContext,
  expected: StageExpectation,
): Promise<StageReadback> {
  const object = await readPublicObject(context, expected.objectId);

  if (object.state !== "ok") {
    return {
      problems: [`object: ${object.reason}`],
      state: object.state === "missing" ? "pending" : "unreadable",
    };
  }

  const problems: string[] = [];

  if (object.data.id !== expected.objectId) {
    problems.push("object: it is a different object");
  }

  if (object.data.templateId !== expected.templateId) {
    problems.push("object: it was made from a different template");
  }

  if (!sameAddress(object.data.owner, expected.owner)) {
    problems.push("object: it is not owned by the sender's own account");
  }

  const differences = tenantCustomDifferences(
    object.data.custom,
    expected.snapshot,
  );

  if (problems.length > 0) {
    return { problems, state: "mismatch" };
  }

  if (differences.length > 0) {
    // Not showing this stage yet: a stage that was sent may still be on its
    // way; anything else is a mismatch the caller decides about.
    return {
      problems: [
        `object: custom is not the ${expected.stage} snapshot (${differences.join(", ")})`,
      ],
      state: "pending",
    };
  }

  const template = await readPublicTemplate(context, expected.templateId);

  if (template.state !== "ok") {
    return { problems: [`template: ${template.reason}`], state: "unreadable" };
  }

  if (template.data.id !== expected.templateId) {
    return { problems: ["template: it is a different template"], state: "mismatch" };
  }

  if (template.data.maxSupply !== 1) {
    return {
      problems: ["template: it does not allow exactly one object"],
      state: "mismatch",
    };
  }

  if (expected.ownerRule) {
    // Right after the mint Dual may not count it on the template yet.
    if (expected.stage === "issued" && template.data.mintedCount === 0) {
      return {
        problems: ["template: Dual does not count the mint on it yet"],
        state: "pending",
      };
    }

    const ruleProblems = ownerRuleTemplateProblems(
      template.data,
      expected.templateId,
    );

    if (ruleProblems.length > 0) {
      return {
        problems: ruleProblems.map((problem) => `template: ${problem}`),
        state: "mismatch",
      };
    }
  }

  const logs = await readActionLog(context, expected.actionId);

  if (logs.state !== "ok") {
    return {
      problems: [`action log: ${logs.reason}`],
      state: logs.state === "missing" ? "pending" : "unreadable",
    };
  }

  const entries = logs.data.filter((entry) => entry.id === expected.actionId);

  if (logs.data.length !== 1 || entries.length !== 1 || !entries[0]) {
    return {
      problems: [
        logs.data.length === 0
          ? "action log: not listed yet"
          : "action log: the answer is not exactly this one action",
      ],
      state: logs.data.length === 0 ? "pending" : "mismatch",
    };
  }

  const entry = entries[0];
  const actionCheck = actionProblems(entry, expected);

  if (actionCheck.length > 0) {
    return {
      problems: actionCheck.map((problem) => `action log: ${problem}`),
      state: "mismatch",
    };
  }

  if (entry.status === "failed") {
    return {
      problems: ["action log: Dual reports the action failed to settle"],
      state: "mismatch",
    };
  }

  if (entry.status !== "completed") {
    return {
      problems: [`action log: status is ${JSON.stringify(entry.status)}, not settled yet`],
      state: "pending",
    };
  }

  const [affected] = entry.affected;
  const objectStateHash = object.data.stateHash;
  const nextStateHash = affected?.nextStateHash ?? null;

  // Settled is not enough: the object as read must be in exactly the state
  // this action left it in. Dual states that state twice, as the object's
  // state_hash and as the action's next_state_hash for it; both must be
  // stated, and be the same hash (sameHash: any 0x prefix and letter case
  // aside). An object that has moved on since, even by an action that left
  // custom as it was, is not this stage.
  if (!statedHash(objectStateHash)) {
    return { problems: ["object: its state_hash is not stated"], state: "mismatch" };
  }

  if (!statedHash(nextStateHash)) {
    return {
      problems: ["action log: next_state_hash is not stated"],
      state: "mismatch",
    };
  }

  if (!sameHash(objectStateHash, nextStateHash)) {
    return {
      problems: ["object: its state_hash is not the action's next_state_hash"],
      state: "mismatch",
    };
  }

  const facts: Record<string, unknown> = {
    account: entry.account?.toLowerCase() ?? null,
    action_id: entry.id,
    data_hash: tenantDataHash(expected.snapshot),
    next_state_hash: nextStateHash,
    nonce: entry.nonce,
    object_state_hash: objectStateHash,
    prev_state_hash: affected?.prevStateHash ?? null,
    stage: expected.stage,
    state_change_id: affected?.stateChangeId ?? null,
    status: entry.status,
  };

  if (expected.ownerRule) {
    // One change per write so far, and nothing else: the object's nonce and
    // its whole public history. A permit or a transfer is one more.
    const rows: HistoryRow[] = [
      ...expected.ownerRule.confirmed,
      {
        actionId: entry.id,
        name: expected.stage === "issued" ? "mint" : "update",
        nextStateHash,
        prevStateHash: affected?.prevStateHash ?? null,
        stateChangeId: affected?.stateChangeId ?? null,
      },
    ];

    if (object.data.nonce !== rows.length) {
      return {
        problems: [
          `object: its nonce is ${object.data.nonce === null ? "not stated" : String(object.data.nonce)}, not ${String(rows.length)}, one per recorded write`,
        ],
        state: "mismatch",
      };
    }

    const history = await readObjectHistory(
      context,
      expected.objectId,
      expected.ownerRule.historyLimit ?? HISTORY_LIMIT,
    );

    if (history.state !== "ok") {
      return {
        problems: [`history: ${history.reason}`],
        state: history.state === "missing" ? "pending" : "unreadable",
      };
    }

    const check = historyProblems(history.data, {
      objectId: expected.objectId,
      owner: expected.owner,
      rows,
    });

    if (check.problems.length > 0) {
      return {
        problems: check.problems.map((problem) => `history: ${problem}`),
        state: "mismatch",
      };
    }

    if (check.lagging) {
      return {
        problems: ["history: Dual has not listed every recorded change yet"],
        state: "pending",
      };
    }

    facts.object_nonce = object.data.nonce;
  }

  return { facts, state: "confirmed" };
}

export type LostActionSettlement =
  | { entry: ActionLogRead; state: "found" }
  | { reason: string; state: "not_applied" }
  | { reason: string; state: "unknown" };

/**
 * Settles an action whose answer was lost, by reading only. Its number was
 * explicit, so exactly one action of the sender account can carry it:
 *
 *   found        that action is listed, and is this one (same kind, same
 *                digest, same object or template)
 *   not_applied  the action listed at that number is plainly another one of
 *                the sender account's (something it states differs), and
 *                Dual reports it settled ("completed"): the number is spent,
 *                so this one can never run
 *   unknown      anything else. Nothing listed at the number proves nothing,
 *                whether the account's number has moved past it or not: the
 *                action may still be on its way, or be listed late. Nor does
 *                another action there that has not settled, or one that
 *                cannot be told apart from this one.
 *
 * Only not_applied lets the caller make a new attempt. An unknown action is
 * read again later and never sent again.
 */
export async function settleLostAction(
  context: TenantContext,
  expected: {
    nonce: number;
    objectId: string | null;
    owner: string;
    snapshot: StageSnapshot;
    stage: AnyTenantStage;
    templateId: string;
  },
): Promise<LostActionSettlement> {
  const listed = await publicRead(
    context,
    "publicActionLogs",
    {
      query: {
        account: expected.owner,
        limit: "25",
        ...(expected.objectId ? { object_id: expected.objectId } : {}),
        order: "desc",
      },
    },
    parseActionLogs,
    "action list",
  );

  if (listed.state !== "ok") {
    return { reason: listed.reason, state: "unknown" };
  }

  const atNonce = listed.data.filter(
    (entry) =>
      entry.nonce === expected.nonce && sameAddress(entry.account, expected.owner),
  );

  if (atNonce.length > 1) {
    return { reason: "more than one action is listed at that number", state: "unknown" };
  }

  const [entry] = atNonce;

  if (entry) {
    const mint = expected.stage === "issued";
    const digest = tenantDataHash(expected.snapshot);
    const ours =
      entry.name === (mint ? "mint" : "update") &&
      sameHash(entry.dataHash, digest) &&
      (mint
        ? entry.params.templateId === null ||
          entry.params.templateId === expected.templateId
        : entry.affected.some((object) => object.id === expected.objectId));

    if (ours) {
      return { entry, state: "found" };
    }

    // Not shown to be this one is not the same as shown to be another: an
    // entry may leave out what it does not know yet. Only something it does
    // state, and that differs from this action, makes it another.
    const statesOther = (value: string | null, own: string | null) =>
      Boolean(value) && value !== own;
    const another =
      statesOther(entry.name, mint ? "mint" : "update") ||
      (statedHash(entry.dataHash) && !sameHash(entry.dataHash, digest)) ||
      (mint
        ? statesOther(entry.params.templateId, expected.templateId)
        : expected.objectId !== null &&
          (statesOther(entry.params.id, expected.objectId) ||
            (entry.affected.length > 0 &&
              !entry.affected.some((object) => object.id === expected.objectId))));

    if (another && entry.status === "completed") {
      return {
        reason: "another action of the account settled at that number",
        state: "not_applied",
      };
    }

    return {
      reason: another
        ? `another action of the account is listed at that number, ${JSON.stringify(entry.status)} rather than completed`
        : "the action listed at that number cannot be told apart from this one",
      state: "unknown",
    };
  }

  // Nothing listed at the number. The account's number is read only to say
  // how things stand, never to decide: unchanged, it does not show that the
  // action never ran; moved on, it does not show what took the number.
  const nonce = await readAccountNonce(context, expected.owner);

  if (nonce.state !== "ok") {
    return { reason: nonce.reason, state: "unknown" };
  }

  return {
    reason:
      nonce.data <= expected.nonce
        ? "nothing is listed at that number, and the account's number has not moved past it yet"
        : "the number moved on but nothing is listed at it yet",
    state: "unknown",
  };
}
