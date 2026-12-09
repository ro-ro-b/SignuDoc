import { randomBytes } from "node:crypto";

// Tenant sending: a Dual workspace (src/lib/dual-workspace) sends one
// ordinary PDF to two guests, who sign in turn after a one-time email code
// and their consent. The install seals the finished PDF with its own
// certificate, exactly as for any other envelope, and every step is recorded
// on the sender organization's OWN Dual Sandbox object:
//
//   issued         minted by the sender, signed in, from a template the app
//                  creates in the sender's organization for this agreement
//   first_signed   the first guest's evidence, recorded with the agreement's
//                  own least-privilege API key
//   second_signed  the second guest's evidence
//   completed      the SHA-256 of the sealed PDF
//
// Nothing here uses the reserved pilot's issuer, organization, template or
// mint account (src/lib/dual-hosted, src/lib/dual-human): each sender's
// record is made by and pinned to that sender's own organization and
// custodial account, proved at the moment it is made.
//
// The public record holds digests and Dual identifiers only: no name, email
// address, title or document content. Each private document behind a digest
// carries a random salt.
//
// Which template an agreement gets, and how its record is checked, follows
// the policy stored with it (TENANT_POLICIES below).
//
// A draft made by the composer that names its guests one by one (1 to 10 of
// them, in signing order), or from an agreement template kept from such a
// draft, is recorded under owner-update-v2, and its object moves through
// issued, signed_1 … signed_N and completed instead:
//
//   issued      the frozen manifest of the ordered guests and their fields
//   signed_i    the i-th guest's private evidence, linked to the one before
//   completed   the last guest's evidence again, and the sealed PDF's SHA-256
//
// Each guest's turn starts only once Dual shows the stage before it, read
// back exactly. Drafts made before (and by the two-guest form and record
// version 1 templates) keep the convention above.
//
// A record version 2 draft made from a template saved as parallel invites
// every guest at Send instead, together, on the one issued record just read
// back, and they sign in any order (TENANT_ROUTINGS below). The object goes
// through exactly the same stages: signed_i is still the i-th guest's
// evidence, recorded in role order once every guest before them in that
// order has signed, whenever each of them did.

/** The snapshot convention this app writes into each object's custom data. */
export const TENANT_SNAPSHOT_SCHEMA = "signudoc-tenant-agreement-v1";

export const TENANT_SNAPSHOT_KEYS = [
  "schema",
  "business_ref",
  "stage",
  "organization_id",
  "source_sha256",
  "manifest_sha256",
  "first_sha256",
  "second_sha256",
  "final_sha256",
] as const;

export const TENANT_HASH_KEYS = [
  "source_sha256",
  "manifest_sha256",
  "first_sha256",
  "second_sha256",
  "final_sha256",
] as const;

export const TENANT_STAGES = [
  "issued",
  "first_signed",
  "second_signed",
  "completed",
] as const;

export type TenantStage = (typeof TENANT_STAGES)[number];
export type TenantHashKey = (typeof TENANT_HASH_KEYS)[number];
export type TenantSnapshot = Record<
  (typeof TENANT_SNAPSHOT_KEYS)[number],
  string
>;

/** owner-update-v2: the snapshot convention for 1 to 10 guests. */
export const TENANT_V2_SNAPSHOT_SCHEMA = "signudoc-tenant-agreement-v2";

/** Exactly these eleven string properties, in this order. */
export const TENANT_V2_SNAPSHOT_KEYS = [
  "schema",
  "business_ref",
  "stage",
  "organization_id",
  "source_sha256",
  "manifest_sha256",
  "signer_count",
  "signed_count",
  "evidence_sha256",
  "previous_evidence_sha256",
  "final_sha256",
] as const;

export type TenantV2Snapshot = Record<
  (typeof TENANT_V2_SNAPSHOT_KEYS)[number],
  string
> & { agreement_type?: string; routing_plan?: string; correction?: string; predecessor?: string; signer_assurance?: string };

/** A snapshot of either convention, as the journal keeps it. */
/** A snapshot of either convention, as the journal keeps it. */
export type StageSnapshot = TenantSnapshot | TenantV2Snapshot;

/** The most guests an owner-update-v2 agreement has; the fewest is one. */
export const TENANT_V2_MAX_SIGNERS = 10;

/** owner-update-v2: the i-th guest's stage is signed_i. */
export const TENANT_V2_SIGNED_STAGES = [
  "signed_1",
  "signed_2",
  "signed_3",
  "signed_4",
  "signed_5",
  "signed_6",
  "signed_7",
  "signed_8",
  "signed_9",
  "signed_10",
] as const;

export type TenantV2SignedStage = (typeof TENANT_V2_SIGNED_STAGES)[number];
export type TenantV2Stage = "completed" | "issued" | TenantV2SignedStage;
/** A stage of either convention: what the journal records. */
export type AnyTenantStage = TenantStage | TenantV2Stage;

export function isTenantSignerCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= TENANT_V2_MAX_SIGNERS
  );
}

/** issued, signed_1 … signed_N, completed: an owner-update-v2 agreement's stages. */
export function tenantV2Stages(signerCount: number): TenantV2Stage[] {
  if (!isTenantSignerCount(signerCount)) {
    throw new TenantError(
      "mismatch",
      "This agreement's number of guests is not one this app records. Nothing is written for it.",
      409,
    );
  }

  return [
    "issued",
    ...TENANT_V2_SIGNED_STAGES.slice(0, signerCount),
    "completed",
  ];
}

/** The stage that records the guest at `position` (1-based). */
export function signedStageOf(position: number): TenantV2SignedStage {
  const stage = TENANT_V2_SIGNED_STAGES[position - 1];

  if (!stage || !Number.isInteger(position)) {
    throw new TenantError("mismatch", "No such guest.", 409);
  }

  return stage;
}

/** 1-based position of a signed_i stage; null for any other stage. */
export function positionOfStage(stage: string): number | null {
  const index = (TENANT_V2_SIGNED_STAGES as readonly string[]).indexOf(stage);

  return index === -1 ? null : index + 1;
}

/**
 * The rule an agreement's template, and every check of its record, follow.
 * Stored with the agreement when it is first recorded and never changed
 * (db/migrations/20261118150000_dual_tenant_policy.sql).
 *
 *   legacy           the release before: mint and update both "private". The
 *                    column's default, so the rows that release made (and any
 *                    an older build makes after a rollback) keep exactly its
 *                    template, digest, checks and published record.
 *   owner-update-v1  mint "private", and update with no access setting of its
 *                    own, so Dual's default owner rule applies: the object's
 *                    current owner, or a valid permit that owner granted. Live
 *                    Sandbox refused an explicit private update by the very
 *                    owner that minted, and settled this one. A permit (or a
 *                    transfer) is one more change in the object's public
 *                    history, so every stage is checked against all of it.
 *   owner-update-v2  the same owner rule, for a draft marked as record
 *                    version 2 (1 to 10 guests): its own snapshot
 *                    convention (TENANT_V2_SNAPSHOT_SCHEMA) and its own
 *                    stages, and its number of guests stored with it. A
 *                    release that knows only the two above refuses it.
 *
 * Any other value is refused (tenantPolicyOf): nothing is written or
 * released for it. So is a known one that does not match the rest of the
 * agreement's record (its number of guests, its draft's record version).
 */
export const TENANT_POLICIES = [
  "legacy",
  "owner-update-v1",
  "owner-update-v2",
] as const;
export type TenantPolicy = (typeof TENANT_POLICIES)[number];

/** What every two-guest (record version 1) agreement is recorded under. */
export const CURRENT_TENANT_POLICY: TenantPolicy = "owner-update-v1";

/** What every record version 2 agreement is recorded under. */
export const TENANT_V2_POLICY = "owner-update-v2" satisfies TenantPolicy;

/** Whether a policy leaves update to Dual's owner rule (all but legacy). */
export function isOwnerRulePolicy(policy: TenantPolicy): boolean {
  return policy !== "legacy";
}

/**
 * The record version a workspace draft is marked with
 * (envelopes.tenant_record_version): 1 for two guests in the convention
 * above, 2 for 1 to 10 guests under owner-update-v2.
 */
export type TenantRecordVersion = 1 | 2;

/**
 * How a workspace agreement's guests are invited
 * (db/migrations/…_dual_tenant_parallel_routing.sql).
 *
 *   ordered   the first guest at Send, each next one once Dual confirms the
 *             signature before theirs. Every agreement and template made
 *             before, and the default of every one since.
 *   parallel  every guest at Send, together, on the issued record just read
 *             back; they sign in any order. Record version 2 only, and only
 *             from a template saved so. The roles' labels and places decide
 *             whose fields are whose, never when anyone signs.
 *
 * Mixed routing uses mixed:1,1,2 internally: contiguous role groups, each
 * released together after the prior group is recorded and read back. Its
 * routing_plan is explicit native custom data at every stage.
 *
 * Frozen into the private manifest at Record on Dual, for non-ordered routing (an
 * ordered manifest names no routing, so every manifest made before builds
 * again byte for byte), and checked against the draft's own at every step.
 */
export const TENANT_ROUTINGS = ["ordered", "parallel"] as const;
export type TenantRouting = (typeof TENANT_ROUTINGS)[number] | `mixed:${string}`;

/** Explicit, contiguous role groups. The compact string is the storage format. */
export function mixedRouting(groups: unknown): TenantRouting {
  if (
    !Array.isArray(groups) ||
    !isTenantSignerCount(groups.length) ||
    groups.some(
      (group, i) =>
        !Number.isInteger(group) ||
        group < 1 ||
        (i === 0
          ? group !== 1
          : group < groups[i - 1] || group > groups[i - 1] + 1),
    )
  ) {
    throw new TenantError(
      "invalid_request",
      "Choose 1 to 10 signing groups in role order, starting at 1 with no skipped groups.",
      400,
    );
  }
  return `mixed:${groups.join(",")}`;
}

export function routingPlanOf(routing: string): string | undefined {
  return routing.startsWith("mixed:") ? routing.slice(6) : undefined;
}

export function routingGroupsOf(
  routing: TenantRouting,
  count: number,
): number[] {
  const plan = routingPlanOf(routing);
  if (plan !== undefined) {
    const groups = plan.split(",").map(Number);
    if (mixedRouting(groups) !== routing || groups.length !== count) {
      throw new TenantError(
        "mismatch",
        "The signing groups do not match the recorded roles.",
        409,
      );
    }
    return groups;
  }
  return Array.from({ length: count }, (_, i) =>
    routing === "parallel" ? 1 : i + 1,
  );
}

/** Position of the final role in the prior group, or zero for the issued stage. */
export function routingPredecessor(
  position: number,
  routing: TenantRouting,
): number {
  const plan = routingPlanOf(routing);
  if (plan === undefined) return routing === "parallel" ? 0 : position - 1;
  const groups = routingGroupsOf(routing, plan.split(",").length);
  const group = groups[position - 1];
  if (group === undefined)
    throw new TenantError("mismatch", "No such signing role.", 409);
  return groups.findIndex((value) => value === group);
}

export function isTenantRouting(value: unknown): value is TenantRouting {
  if ((TENANT_ROUTINGS as readonly unknown[]).includes(value)) return true;
  if (typeof value !== "string" || !value.startsWith("mixed:")) return false;
  try {
    return mixedRouting(value.slice(6).split(",").map(Number)) === value;
  } catch {
    return false;
  }
}

/**
 * The routing an agreement's private manifest names: "parallel" where it
 * says so, "ordered" where it names none. Null when it names anything else,
 * or cannot be read.
 */
export function frozenRoutingOf(manifest: Uint8Array): TenantRouting | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(Buffer.from(manifest).toString("utf8"));
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  if (!Object.hasOwn(parsed, "routing")) {
    return "ordered";
  }

  const routing = (parsed as { routing?: unknown }).routing;
  return isTenantRouting(routing) && routing !== "ordered" ? routing : null;
}

/** A draft's record version, or a refusal for one this app does not know. */
export function draftRecordVersionOf(value: unknown): TenantRecordVersion {
  const version = typeof value === "string" ? Number(value) : value;

  if (version === 1 || version === 2) {
    return version;
  }

  throw new TenantError(
    "mismatch",
    "This draft was made by a version of the app that records it differently. Nothing is recorded or sent for it here.",
    409,
  );
}

/**
 * owner-update-v1: the template's actions, exactly as created and as Dual
 * must state them (in name order). No alias, editor, validators, other access
 * or other action.
 */
export const OWNER_RULE_TEMPLATE_ACTIONS = [
  { access: { type: "private" }, name: "mint" },
  { name: "update" },
] as const;

/**
 * An agreement's policy, or a refusal when it is not one this app knows, or
 * does not match what else the agreement states about its convention: its
 * number of guests (owner-update-v2 only, 1 to 10) and its draft's record
 * version. Either is checked when given; a stored agreement gives both.
 */
export function tenantPolicyOf(agreement: {
  policy: string;
  recordVersion?: number | null;
  signerCount?: number | null;
}): TenantPolicy {
  const known = (TENANT_POLICIES as readonly string[]).includes(
    agreement.policy,
  );
  const v2 = agreement.policy === TENANT_V2_POLICY;
  const version = agreement.recordVersion;
  const count = agreement.signerCount;

  if (
    known &&
    (version === undefined || version === null || version === (v2 ? 2 : 1)) &&
    (count === undefined || (v2 ? isTenantSignerCount(count) : count === null))
  ) {
    return agreement.policy as TenantPolicy;
  }

  throw new TenantError(
    "mismatch",
    known
      ? "This agreement's record does not match the policy it is recorded under. Nothing is written or released for it; stop and investigate."
      : "This agreement is recorded under a policy this version of the app does not know. Nothing is written or released for it.",
    409,
  );
}

/** What an agreement's record follows, from its policy, checked as tenantPolicyOf does. */
export type TenantRecordShape =
  | {
      policy: "legacy" | "owner-update-v1";
      routing: "ordered";
      signerCount: 2;
      stages: readonly TenantStage[];
      version: 1;
    }
  | {
      policy: "owner-update-v2";
      /** How its guests are invited; their signatures are recorded in role order either way. */
      routing: TenantRouting;
      signerCount: number;
      stages: readonly TenantV2Stage[];
      version: 2;
    };

/**
 * The convention a stored agreement follows. Every step that writes, sends,
 * releases, renews or retires anything for an agreement asks this first, so
 * an agreement this version cannot account for is left exactly as it is.
 *
 * Its routing is the one its frozen manifest names (ordered where it names
 * none, as every manifest made before), parallel only under owner-update-v2,
 * and, where the draft's own is given (envelopes.tenant_routing, read with
 * the agreement), exactly the draft's: a routing that drifted from the one
 * recorded is refused like any other record this version cannot account for.
 */
export function tenantRecordOf(agreement: {
  /** The draft's routing, as stored; checked against the manifest's when given. */
  draftRouting?: string | null;
  /** The frozen manifest; without it, the agreement is ordered. */
  manifest?: Uint8Array | null;
  policy: string;
  recordVersion?: number | null;
  signerCount: number | null;
}): TenantRecordShape {
  const policy = tenantPolicyOf(agreement);
  const routing = agreement.manifest
    ? frozenRoutingOf(agreement.manifest)
    : "ordered";

  if (
    routing === null ||
    (routing !== "ordered" && policy !== TENANT_V2_POLICY) ||
    (agreement.draftRouting !== undefined && agreement.draftRouting !== routing)
  ) {
    throw new TenantError(
      "mismatch",
      "How this agreement's guests are invited is not the way it was recorded on Dual. Nothing is written, sent or released for it; stop and investigate.",
      409,
    );
  }

  if (policy === TENANT_V2_POLICY) {
    const signerCount = agreement.signerCount!;
    routingGroupsOf(routing, signerCount);

    return {
      policy,
      routing,
      signerCount,
      stages: tenantV2Stages(signerCount),
      version: 2,
    };
  }

  return {
    policy,
    routing: "ordered",
    signerCount: 2,
    stages: TENANT_STAGES,
    version: 1,
  };
}

/** The stages written after the sender has left, with the agreement's key. */
export const DEFERRED_STAGES = [
  "first_signed",
  "second_signed",
  "completed",
] as const;

export type DeferredStage = (typeof DEFERRED_STAGES)[number];

/** The hashes each stage carries. Every later stage keeps the earlier ones. */
export const TENANT_STAGE_HASHES: Record<TenantStage, readonly TenantHashKey[]> =
  {
    issued: ["source_sha256", "manifest_sha256"],
    first_signed: ["source_sha256", "manifest_sha256", "first_sha256"],
    second_signed: [
      "source_sha256",
      "manifest_sha256",
      "first_sha256",
      "second_sha256",
    ],
    completed: [...TENANT_HASH_KEYS],
  };

/** Every write the app makes for one agreement, each journalled before it is sent. */
export const TENANT_WRITE_STEPS = [
  "template",
  "authority",
  ...TENANT_STAGES,
  ...TENANT_V2_SIGNED_STAGES,
] as const;

export type TenantWriteStep = (typeof TENANT_WRITE_STEPS)[number];

export const DUAL_ID_PATTERN = /^[0-9a-f]{24}$/;
export const DUAL_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
export const HEX64_PATTERN = /^[0-9a-f]{64}$/;
export const ACTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const API_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** "SDT-" and twelve characters: random, public, and naming nobody. */
export const BUSINESS_REF_PATTERN = /^SDT-[0-9A-Z]{12}$/;

const REF_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function newBusinessRef(): string {
  const bytes = randomBytes(12);
  let ref = "";

  for (const byte of bytes) {
    ref += REF_ALPHABET[byte % REF_ALPHABET.length];
  }

  return `SDT-${ref}`;
}

/** The template's name in the sender's organization: unique per agreement. */
export function templateNameFor(businessRef: string): string {
  return `signudoc-agreement-${businessRef.toLowerCase()}`;
}

/** The agreement's API key at Dual. A new attempt gets a new name. */
export function authorityNameFor(businessRef: string, attempt: number): string {
  return `signudoc-${businessRef.toLowerCase()}-${String(attempt)}`;
}

/**
 * The one permission the agreement's key carries: running actions. Reading
 * back is done on the public routes and needs no permission at all. The key
 * cannot create templates or keys, read the organization, or delete
 * anything; the template it acts under allows only mint and update.
 */
export const AUTHORITY_PERMISSIONS = [
  {
    crud: { create: true, delete: false, read: false, update: false },
    resource: "ebus.actions",
  },
] as const;

/** What the sender's own role must allow for the app to record the agreement. */
export const REQUIRED_SENDER_PERMISSIONS = [
  ["templates", "create"],
  ["templates", "read"],
  ["api-keys", "create"],
  ["api-keys", "read"],
  ["api-keys", "delete"],
  ["ebus.actions", "create"],
  ["organizations", "read"],
] as const;

/** Hours the agreement's key outlives the envelope's deadline, at most. */
export const AUTHORITY_MARGIN_HOURS = 48;
/** Dual's own ceiling for a key's lifetime. */
export const AUTHORITY_MAX_HOURS = 8760;

/** How long a tenant envelope may be out for signature, in days. */
export const TENANT_DEADLINE_DAYS = { default: 14, max: 60, min: 1 } as const;

/** Guests, in signing order. */
export const TENANT_GUEST_SLOTS = ["first", "second"] as const;
export type TenantGuestSlot = (typeof TENANT_GUEST_SLOTS)[number];

/**
 * Why Dual refused a write, as a label from this allowlist. Only the label
 * is kept, with the HTTP status, Dual's numeric code and the request id:
 * never Dual's own message text, which may be reworded at any time and is
 * not this app's to store or show.
 */
export const TENANT_REFUSAL_REASONS = [
  "action_number",
  "balance",
  "credential",
  "data",
  "not_found",
  "owner",
  "permission",
  "request",
  "signature",
  "supply",
  "template_action",
  "unrecognised",
  "unrecorded",
  "unstated",
] as const;

export type TenantRefusalReason = (typeof TENANT_REFUSAL_REASONS)[number];

const REFUSAL_TEXT: Record<TenantRefusalReason, string> = {
  action_number: "the action number was not the account's current one",
  balance: "the organization's balance could not pay the fee",
  credential: "the credential was not accepted (expired, revoked or signed out)",
  data: "the data sent was not accepted",
  not_found: "Dual did not find the object or template",
  owner: "the object is not held by the account acting",
  permission: "the credential is not allowed to do this",
  request: "Dual could not read the request",
  signature: "the signature or signer was not accepted",
  supply: "the template's supply is used up",
  template_action: "the template does not allow this action",
  unrecognised: "Dual's reason is not one this app recognises",
  unrecorded: "its reason was not recorded",
  unstated: "Dual stated no reason",
};

/** Dual's documented error codes (the SDK's "Error codes" table). */
const DUAL_ERROR_CODES: Record<number, string> = {
  3: "something in the request is wrong",
  4: "a deadline was exceeded",
  5: "not found",
  7: "not allowed",
  8: "too many requests",
  10: "another request got there first",
  12: "not available",
  13: "something went wrong at Dual",
  14: "a service Dual needs is unavailable",
  16: "not signed in",
};

export const DUAL_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export type TenantRefusal = {
  code: number | null;
  reason: TenantRefusalReason;
  requestId: string | null;
  status: number | null;
};

/**
 * Whether sending the same again cannot be expected to fare better. Busy
 * (429), not taken (503) and "another request got there first" (409, code
 * 10) may: nothing happened and the next try is new. So may the owner's own
 * session answered 401, once they sign in again. Anything else is held.
 */
export function isPermanentRefusal(
  refusal: Pick<TenantRefusal, "code" | "status">,
  credential: "authority" | "session",
): boolean {
  const { code, status } = refusal;

  return !(
    status === 429 ||
    status === 503 ||
    (status === 409 && code === 10) ||
    (status === 401 && credential === "session")
  );
}

/** A refusal in words that are all this app's own. */
export function describeRefusal(
  refusal: TenantRefusal,
  credential: "authority" | "session",
): string {
  const meaning = refusal.code === null ? undefined : DUAL_ERROR_CODES[refusal.code];
  const code =
    refusal.code === null
      ? ""
      : `, code ${String(refusal.code)}${meaning ? ` (${meaning})` : ""}`;

  return `Dual refused it with ${credential === "authority" ? "the agreement's key" : "your own session"}: HTTP ${refusal.status === null ? "unknown" : String(refusal.status)}${code}; ${REFUSAL_TEXT[refusal.reason]}${refusal.requestId ? `. Dual request id ${refusal.requestId}` : ""}`;
}

export type TenantErrorCode =
  | "authority_unavailable"
  | "conflict"
  | "dual_refused"
  | "dual_uncertain"
  | "dual_unavailable"
  | "duplicate_document"
  | "forbidden"
  | "identity_unproved"
  | "invalid_request"
  | "mismatch"
  | "not_found"
  | "not_ready"
  | "tenant_off";

/**
 * A refusal of tenant sending, with the HTTP status the route answers and
 * only what is safe to show. Never carries a token, a key or Dual's own
 * message text.
 */
export class TenantError extends Error {
  readonly code: TenantErrorCode;
  readonly status: number;

  constructor(code: TenantErrorCode, message: string, status = 409) {
    super(message);
    this.name = "TenantError";
    this.code = code;
    this.status = status;
  }
}
