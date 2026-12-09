import { createHash } from "node:crypto";

import { canonicalJson } from "../utils/canonical-json.ts";
import {
  DUAL_HASH_KEYS,
  DUAL_SNAPSHOT_KEYS,
  DUAL_SNAPSHOT_SCHEMA,
  DUAL_STAGE_HASHES,
  DUAL_STAGES,
  HEX64_PATTERN,
  type DualHashKey,
  type DualSnapshot,
  type DualStage,
} from "./protocol.ts";

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A copy with every object's keys in sorted order, for stable file bytes. */
export function sortKeysDeep(value: unknown): unknown {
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
 * The exact bytes of a private ceremony document (manifest, evidence,
 * receipt): indented JSON with sorted keys and one trailing newline. The
 * public commitment to it is the SHA-256 of these bytes.
 */
export function documentBytes(value: unknown): Buffer {
  return Buffer.from(
    `${JSON.stringify(sortKeysDeep(value), null, 2)}\n`,
    "utf8",
  );
}

/**
 * params.data_hash of the native Dual mint or update that records `custom`:
 * "0x" + SHA-256 of the UTF-8 bytes of compact, recursively key-sorted
 * {"custom": custom}.
 */
export function dualDataHash(custom: unknown): string {
  return `0x${sha256Hex(Buffer.from(canonicalJson({ custom }), "utf8"))}`;
}

/** Hashes are compared without regard to a 0x prefix or letter case. */
export function sameHash(left: unknown, right: unknown): boolean {
  const normalize = (value: unknown) =>
    typeof value === "string" ? value.toLowerCase().replace(/^0x/, "") : null;
  const a = normalize(left);

  return a !== null && a.length > 0 && a === normalize(right);
}

export function stageIndex(stage: DualStage): number {
  return DUAL_STAGES.indexOf(stage);
}

export function previousStage(stage: DualStage): DualStage | null {
  return DUAL_STAGES[stageIndex(stage) - 1] ?? null;
}

export function isDualStage(value: unknown): value is DualStage {
  return (
    typeof value === "string" &&
    (DUAL_STAGES as readonly string[]).includes(value)
  );
}

/** "1-issued.json" … "4-completed.json". */
export function snapshotFileName(stage: DualStage): string {
  return `${String(stageIndex(stage) + 1)}-${stage}.json`;
}

/**
 * The snapshot of a stage: the eight string properties in their fixed
 * order. A hash the stage does not carry yet is the empty string.
 */
export function buildSnapshot(
  businessRef: string,
  stage: DualStage,
  hashes: Partial<Record<DualHashKey, string>>,
): DualSnapshot {
  const snapshot = {
    schema: DUAL_SNAPSHOT_SCHEMA,
    business_ref: businessRef,
    stage,
  } as DualSnapshot;

  for (const key of DUAL_HASH_KEYS) {
    if (DUAL_STAGE_HASHES[stage].includes(key)) {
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

/** The copyable file: indented JSON in the contract's key order. */
export function snapshotBytes(snapshot: DualSnapshot): Buffer {
  const ordered = Object.fromEntries(
    DUAL_SNAPSHOT_KEYS.map((key) => [key, snapshot[key]]),
  );

  return Buffer.from(`${JSON.stringify(ordered, null, 2)}\n`, "utf8");
}

/** Everything wrong with a value that should be the snapshot of `stage`. */
export function snapshotProblems(
  value: unknown,
  stage: DualStage,
  businessRef: string,
): string[] {
  if (!isPlainObject(value)) {
    return ["not a JSON object"];
  }

  const problems: string[] = [];
  const keys = Object.keys(value);

  for (const key of DUAL_SNAPSHOT_KEYS) {
    if (!keys.includes(key)) {
      problems.push(`missing "${key}"`);
    } else if (typeof value[key] !== "string") {
      problems.push(`"${key}" is not a string`);
    }
  }

  for (const key of keys) {
    if (!(DUAL_SNAPSHOT_KEYS as readonly string[]).includes(key)) {
      problems.push(`unexpected "${key}"`);
    }
  }

  if (problems.length > 0) {
    return problems;
  }

  if (value.schema !== DUAL_SNAPSHOT_SCHEMA) {
    problems.push(`schema is not ${DUAL_SNAPSHOT_SCHEMA}`);
  }

  if (value.business_ref !== businessRef) {
    problems.push(`business_ref is not ${businessRef}`);
  }

  if (value.stage !== stage) {
    problems.push(`stage is not ${stage}`);
  }

  for (const key of DUAL_HASH_KEYS) {
    const hash = value[key] as string;

    if (DUAL_STAGE_HASHES[stage].includes(key)) {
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
 * Exact comparison of an observed object.custom with a snapshot. The order
 * of keys does not matter; anything missing, different or extra does.
 */
export function customDifferences(
  observed: unknown,
  expected: DualSnapshot,
): string[] {
  if (!isPlainObject(observed)) {
    return ["custom is not a JSON object"];
  }

  const differences: string[] = [];

  for (const key of DUAL_SNAPSHOT_KEYS) {
    if (!Object.hasOwn(observed, key)) {
      differences.push(`missing "${key}"`);
    } else if (observed[key] !== expected[key]) {
      differences.push(`"${key}" differs`);
    }
  }

  for (const key of Object.keys(observed)) {
    if (!(DUAL_SNAPSHOT_KEYS as readonly string[]).includes(key)) {
      differences.push(`unexpected "${key}"`);
    }
  }

  return differences;
}

/** A later stage must carry every earlier hash forward unchanged. */
export function carriesForward(
  earlier: DualSnapshot,
  later: DualSnapshot,
): boolean {
  return DUAL_HASH_KEYS.every(
    (key) => earlier[key] === "" || later[key] === earlier[key],
  );
}
