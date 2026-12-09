import { SUCCESSOR_POINTER } from "../dual-contracts/successor-pointer.ts";
import { CORRECTION_POINTER } from "./correction-pointer.ts";
import { agreementTypeMatchesLinks } from "../../../public/verify/tenant/private-receipt-check.js";
import { createHash } from "node:crypto";

import { canonicalJson } from "../utils/canonical-json.ts";
import {
  HEX64_PATTERN,
  isTenantSignerCount,
  mixedRouting,
  positionOfStage,
  TENANT_HASH_KEYS,
  TENANT_SNAPSHOT_KEYS,
  TENANT_SNAPSHOT_SCHEMA,
  TENANT_STAGE_HASHES,
  TENANT_STAGES,
  TENANT_V2_SIGNED_STAGES,
  TENANT_V2_SNAPSHOT_KEYS,
  TENANT_V2_SNAPSHOT_SCHEMA,
  type AnyTenantStage,
  type StageSnapshot,
  type TenantHashKey,
  type TenantSnapshot,
  type TenantStage,
  type TenantV2Snapshot,
  type TenantV2Stage,
} from "./protocol.ts";

// The public snapshot each stage writes into the object's custom data, and
// the digests that tie it to Dual's own record of the action.

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A copy with every object's keys sorted, for stable file bytes. */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }

  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => [key, sortKeysDeep(value[key])]),
    );
  }

  return value;
}

/**
 * The exact bytes of a private document (manifest, evidence): indented JSON
 * with sorted keys and one trailing newline. Its public commitment is the
 * SHA-256 of these bytes.
 */
export function documentBytes(value: unknown): Buffer {
  return Buffer.from(
    `${JSON.stringify(sortKeysDeep(value), null, 2)}\n`,
    "utf8",
  );
}

/**
 * params.data_hash of the native Dual mint or update that records `custom`:
 * "0x" + SHA-256 of compact, recursively key-sorted {"custom": custom}. The
 * same rule the pilot's records were read back with.
 */
export function tenantDataHash(custom: unknown): string {
  return `0x${sha256Hex(Buffer.from(canonicalJson({ custom }), "utf8"))}`;
}

/** Hashes compare without regard to a 0x prefix or letter case. */
export function sameHash(left: unknown, right: unknown): boolean {
  const normalize = (value: unknown) =>
    typeof value === "string" ? value.toLowerCase().replace(/^0x/, "") : null;
  const a = normalize(left);

  return a !== null && a.length > 0 && a === normalize(right);
}

export function sameAddress(left: unknown, right: unknown): boolean {
  return (
    typeof left === "string" &&
    typeof right === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(left) &&
    /^0x[0-9a-fA-F]{40}$/.test(right) &&
    left.toLowerCase() === right.toLowerCase()
  );
}

export function previousTenantStage(stage: TenantStage): TenantStage | null {
  return TENANT_STAGES[TENANT_STAGES.indexOf(stage) - 1] ?? null;
}

export function isTenantStage(value: unknown): value is TenantStage {
  return (
    typeof value === "string" &&
    (TENANT_STAGES as readonly string[]).includes(value)
  );
}

/** A stage of either convention: a write the journal holds to "confirmed once". */
export function isJournalStage(value: unknown): value is AnyTenantStage {
  return (
    isTenantStage(value) ||
    (typeof value === "string" &&
      (TENANT_V2_SIGNED_STAGES as readonly string[]).includes(value))
  );
}

/** The stage before `stage` in an agreement's own list of stages. */
export function previousStageIn(
  stages: readonly AnyTenantStage[],
  stage: AnyTenantStage,
): AnyTenantStage | null {
  const index = stages.indexOf(stage);

  return index > 0 ? (stages[index - 1] ?? null) : null;
}

/** The keys of the convention a snapshot names in its schema. */
export function snapshotKeysOf(
  snapshot: {
    schema?: unknown;
    fingerprint?: unknown;
    agreement_type?: unknown;
    routing_plan?: unknown;
    correction?: unknown;
    predecessor?: unknown;
    signer_assurance?: unknown;
  } | null,
): readonly string[] {
  if (snapshot && Object.keys(snapshot).length === 1 && snapshot.fingerprint !== undefined) {
    return ["fingerprint"];
  }
  return snapshot?.schema === TENANT_V2_SNAPSHOT_SCHEMA
    ? [
        ...TENANT_V2_SNAPSHOT_KEYS,
        ...(snapshot.agreement_type !== undefined ? ["agreement_type"] : []),
        ...(snapshot.routing_plan !== undefined ? ["routing_plan"] : []),
        ...(snapshot.correction !== undefined ? ["correction"] : []),
        ...(snapshot.predecessor !== undefined ? ["predecessor"] : []),
        ...(snapshot.signer_assurance !== undefined ? ["signer_assurance"] : []),
      ]
    : TENANT_SNAPSHOT_KEYS;
}

export function isTenantV2Snapshot(
  snapshot: StageSnapshot | null | undefined,
): snapshot is TenantV2Snapshot {
  return snapshot?.schema === TENANT_V2_SNAPSHOT_SCHEMA;
}

/** A two-guest snapshot, or null for one of the other convention. */
export function asTenantSnapshot(
  snapshot: StageSnapshot | null | undefined,
): TenantSnapshot | null {
  return snapshot && snapshot.schema === TENANT_SNAPSHOT_SCHEMA
    ? (snapshot as TenantSnapshot)
    : null;
}

/**
 * The snapshot of a stage: the nine string properties in their fixed order.
 * A hash the stage does not carry yet is the empty string.
 */
export function buildTenantSnapshot(
  input: { businessRef: string; organizationId: string },
  stage: TenantStage,
  hashes: Partial<Record<TenantHashKey, string>>,
): TenantSnapshot {
  const snapshot = {
    schema: TENANT_SNAPSHOT_SCHEMA,
    business_ref: input.businessRef,
    stage,
    organization_id: input.organizationId,
  } as TenantSnapshot;

  for (const key of TENANT_HASH_KEYS) {
    if (TENANT_STAGE_HASHES[stage].includes(key)) {
      const value = hashes[key];

      if (typeof value !== "string" || !HEX64_PATTERN.test(value)) {
        throw new Error(
          `The ${stage} snapshot needs ${key} as 64 lowercase hex characters.`,
        );
      }

      snapshot[key] = value;
    } else {
      snapshot[key] = "";
    }
  }

  return snapshot;
}

/** The snapshot as stored in jsonb comes back in any key order: fix it. */
export function orderedTenantSnapshot(value: unknown): TenantSnapshot {
  const record = isPlainObject(value) ? value : {};

  return Object.fromEntries(
    TENANT_SNAPSHOT_KEYS.map((key) => [
      key,
      typeof record[key] === "string" ? record[key] : "",
    ]),
  ) as TenantSnapshot;
}

/**
 * The same for a snapshot of either convention, in the key order of the
 * convention its schema names (the two-guest one unless it names v2).
 */
export function orderedStageSnapshot(value: unknown): StageSnapshot {
  const record = isPlainObject(value) ? value : {};

  return Object.fromEntries(
    snapshotKeysOf(record).map((key) => [
      key,
      typeof record[key] === "string" ? record[key] : "",
    ]),
  ) as StageSnapshot;
}

/** The template's starting custom data: every key, every value empty. */
export function emptyTenantCustom(): Record<string, string> {
  return Object.fromEntries(TENANT_SNAPSHOT_KEYS.map((key) => [key, ""]));
}

/** owner-update-v2: the template's starting custom data, every value empty. */
export function emptyTenantV2Custom(): Record<string, string> {
  return Object.fromEntries(TENANT_V2_SNAPSHOT_KEYS.map((key) => [key, ""]));
}

/**
 * Exact comparison of an observed object custom with a snapshot of either
 * convention. Key order does not matter; anything missing, different or
 * extra does.
 */
export function tenantCustomDifferences(
  observed: unknown,
  expected: StageSnapshot,
): string[] {
  if (!isPlainObject(observed)) {
    return ["custom is not a JSON object"];
  }

  const keys = snapshotKeysOf(expected);
  const wanted = expected as Record<string, string>;
  const differences: string[] = [];

  for (const key of keys) {
    if (!Object.hasOwn(observed, key)) {
      differences.push(`missing "${key}"`);
    } else if (observed[key] !== wanted[key]) {
      differences.push(`"${key}" differs`);
    }
  }

  for (const key of Object.keys(observed)) {
    if (!keys.includes(key)) {
      differences.push(`unexpected "${key}"`);
    }
  }

  return differences;
}

// ---------------------------------------------------------------- owner-update-v2

export type TenantV2Statics = {
  agreementType?: string;
  signerAssurance?: string;
  routingPlan?: string;
  correction?: string;
  predecessor?: string;
  businessRef: string;
  manifestSha256: string;
  organizationId: string;
  signerCount: number;
  sourceSha256: string;
};

/**
 * What a v2 stage's snapshot carries, beyond what every stage carries:
 *
 *   issued      signed_count "0"; no evidence, no final digest
 *   signed_i    signed_count i; evidence_sha256 the i-th guest's evidence,
 *               previous_evidence_sha256 the (i-1)-th's ("" for the first);
 *               no final digest
 *   completed   signed_count N; the last guest's evidence and previous
 *               evidence again, and final_sha256
 */
function v2StageRule(stage: string, signerCount: number) {
  if (stage === "issued") {
    return { evidence: false, final: false, previous: false, signed: 0 };
  }

  if (stage === "completed") {
    return {
      evidence: true,
      final: true,
      previous: signerCount > 1,
      signed: signerCount,
    };
  }

  const position = positionOfStage(stage);

  if (position === null || position > signerCount) {
    return null;
  }

  return { evidence: true, final: false, previous: position > 1, signed: position };
}

/** The snapshot of a v2 stage: the eleven string properties in their fixed order. */
export function buildTenantV2Snapshot(
  statics: TenantV2Statics,
  stage: TenantV2Stage,
  values: { evidence?: string; final?: string; previous?: string },
): TenantV2Snapshot {
  const rule = isTenantSignerCount(statics.signerCount)
    ? v2StageRule(stage, statics.signerCount)
    : null;

  if (!rule) {
    throw new Error(`${stage} is not a stage of an agreement of ${String(statics.signerCount)} guests.`);
  }

  const hash = (key: string, value: string | undefined, carried: boolean) => {
    if (!carried) {
      return "";
    }

    if (typeof value !== "string" || !HEX64_PATTERN.test(value)) {
      throw new Error(
        `The ${stage} snapshot needs ${key} as 64 lowercase hex characters.`,
      );
    }

    return value;
  };

  return {
    schema: TENANT_V2_SNAPSHOT_SCHEMA,
    business_ref: statics.businessRef,
    stage,
    organization_id: statics.organizationId,
    source_sha256: hash("source_sha256", statics.sourceSha256, true),
    manifest_sha256: hash("manifest_sha256", statics.manifestSha256, true),
    signer_count: String(statics.signerCount),
    signed_count: String(rule.signed),
    evidence_sha256: hash("evidence_sha256", values.evidence, rule.evidence),
    previous_evidence_sha256: hash(
      "previous_evidence_sha256",
      values.previous,
      rule.previous,
    ),
    final_sha256: hash("final_sha256", values.final, rule.final),
    ...(statics.agreementType ? { agreement_type: statics.agreementType } : {}),
    ...(statics.predecessor ? { predecessor: statics.predecessor } : {}),
    ...(statics.signerAssurance ? { signer_assurance: statics.signerAssurance } : {}),
    ...(statics.correction ? { correction: statics.correction } : {}),
    ...(statics.routingPlan !== undefined
      ? { routing_plan: statics.routingPlan }
      : {}),
  };
}

/** Everything wrong with a value that should be the v2 snapshot of `stage`. */
export function tenantV2SnapshotProblems(
  value: unknown,
  stage: string,
  expected: {
    businessRef: string;
    organizationId: string;
    signerCount: number;
  },
): string[] {
  if (!isPlainObject(value)) {
    return ["not a JSON object"];
  }

  const problems: string[] = [];

  for (const key of snapshotKeysOf(value)) {
    if (typeof value[key] !== "string") {
      problems.push(`"${key}" is missing or not a string`);
    }
  }

  for (const key of Object.keys(value)) {
    if (!snapshotKeysOf(value).includes(key)) {
      problems.push(`unexpected "${key}"`);
    }
  }

  if (problems.length > 0) {
    return problems;
  }

  const rule = isTenantSignerCount(expected.signerCount)
    ? v2StageRule(stage, expected.signerCount)
    : null;

  if (!rule) {
    return [`${stage} is not a stage of this agreement`];
  }

  if (value.schema !== TENANT_V2_SNAPSHOT_SCHEMA) {
    problems.push(`schema is not ${TENANT_V2_SNAPSHOT_SCHEMA}`);
  }

  if (value.business_ref !== expected.businessRef) {
    problems.push("business_ref is not this agreement's");
  }

  if (value.organization_id !== expected.organizationId) {
    problems.push("organization_id is not the sender organization");
  }

  if (value.stage !== stage) {
    problems.push(`stage is not ${stage}`);
  }

  if (
    value.predecessor !== undefined &&
    (typeof value.predecessor !== "string" ||
      !SUCCESSOR_POINTER.test(value.predecessor))
  )
    problems.push("invalid predecessor");
  if (value.correction !== undefined && (typeof value.correction !== "string" || !CORRECTION_POINTER.test(value.correction))) {
    problems.push("invalid correction pointer");
  }
  if (value.agreement_type !== undefined && !agreementTypeMatchesLinks(value.agreement_type, value.predecessor, value.correction)) {
    problems.push("invalid agreement type");
  }
  if (value.signer_assurance !== undefined && value.signer_assurance !== "eideasy-certificate-v1" && value.signer_assurance !== "sk-smart-id-demo-v1") problems.push("invalid signer certificate policy");
  if (value.routing_plan !== undefined) {
    try {
      const groups = String(value.routing_plan).split(",").map(Number);
      if (mixedRouting(groups) !== `mixed:${String(value.routing_plan)}` || groups.length !== expected.signerCount) throw new Error();
    } catch { problems.push("routing_plan is not a contiguous plan for every signer"); }
  }

  if (value.signer_assurance === "sk-smart-id-demo-v1" && value.signer_count !== "1") problems.push("invalid demo signer count");
  if (value.signer_count !== String(expected.signerCount)) {
    problems.push("signer_count is not this agreement's number of guests");
  }

  if (value.signed_count !== String(rule.signed)) {
    problems.push(`signed_count is not ${String(rule.signed)}`);
  }

  for (const [key, carried] of [
    ["source_sha256", true],
    ["manifest_sha256", true],
    ["evidence_sha256", rule.evidence],
    ["previous_evidence_sha256", rule.previous],
    ["final_sha256", rule.final],
  ] as const) {
    const hash = value[key] as string;

    if (carried) {
      if (!HEX64_PATTERN.test(hash)) {
        problems.push(`${key} is not 64 lowercase hex characters`);
      }
    } else if (hash !== "") {
      problems.push(`${key} must be empty at stage ${stage}`);
    }
  }

  return problems;
}

/**
 * A later v2 stage keeps everything static unchanged, and links to the one
 * before: signed_i+1 names signed_i's evidence as its previous evidence, and
 * completed repeats the last guest's evidence and previous evidence.
 */
export function v2CarriesForward(
  earlier: TenantV2Snapshot,
  later: TenantV2Snapshot,
): boolean {
  const statics = [
    "schema",
    "business_ref",
    "organization_id",
    "source_sha256",
    "manifest_sha256",
    "signer_count",
    "agreement_type",
  ] as const;

  if (
    earlier.signer_assurance !== later.signer_assurance ||
    earlier.predecessor !== later.predecessor ||
    earlier.correction !== later.correction ||
    earlier.routing_plan !== later.routing_plan ||
    statics.some((key) => earlier[key] !== later[key])
  ) {
    return false;
  }

  if (later.stage === "completed") {
    return (
      earlier.evidence_sha256 === later.evidence_sha256 &&
      earlier.previous_evidence_sha256 === later.previous_evidence_sha256
    );
  }

  return earlier.stage === "issued"
    ? later.previous_evidence_sha256 === ""
    : later.previous_evidence_sha256 === earlier.evidence_sha256;
}

/** Everything wrong with a value that should be the snapshot of `stage`. */
export function tenantSnapshotProblems(
  value: unknown,
  stage: TenantStage,
  expected: { businessRef: string; organizationId: string },
): string[] {
  if (!isPlainObject(value)) {
    return ["not a JSON object"];
  }

  const problems: string[] = [];

  for (const key of TENANT_SNAPSHOT_KEYS) {
    if (typeof value[key] !== "string") {
      problems.push(`"${key}" is missing or not a string`);
    }
  }

  for (const key of Object.keys(value)) {
    if (!(TENANT_SNAPSHOT_KEYS as readonly string[]).includes(key)) {
      problems.push(`unexpected "${key}"`);
    }
  }

  if (problems.length > 0) {
    return problems;
  }

  if (value.schema !== TENANT_SNAPSHOT_SCHEMA) {
    problems.push(`schema is not ${TENANT_SNAPSHOT_SCHEMA}`);
  }

  if (value.business_ref !== expected.businessRef) {
    problems.push("business_ref is not this agreement's");
  }

  if (value.organization_id !== expected.organizationId) {
    problems.push("organization_id is not the sender organization");
  }

  if (value.stage !== stage) {
    problems.push(`stage is not ${stage}`);
  }

  for (const key of TENANT_HASH_KEYS) {
    const hash = value[key] as string;

    if (TENANT_STAGE_HASHES[stage].includes(key)) {
      if (!HEX64_PATTERN.test(hash)) {
        problems.push(`${key} is not 64 lowercase hex characters`);
      }
    } else if (hash !== "") {
      problems.push(`${key} must be empty at stage ${stage}`);
    }
  }

  return problems;
}

/** A later stage must carry every earlier hash forward unchanged. */
export function carriesForward(
  earlier: TenantSnapshot,
  later: TenantSnapshot,
): boolean {
  return TENANT_HASH_KEYS.every(
    (key) => earlier[key] === "" || later[key] === earlier[key],
  );
}
