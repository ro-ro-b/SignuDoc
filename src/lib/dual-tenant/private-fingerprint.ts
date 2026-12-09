import { createHash } from "node:crypto";

import { canonicalJson } from "../utils/canonical-json.ts";
import {
  TenantError,
  TENANT_V2_SNAPSHOT_SCHEMA,
  type StageSnapshot,
} from "./protocol.ts";
import { isPlainObject, snapshotKeysOf } from "./snapshot.ts";
import type { TenantAgreement } from "./store.ts";

/** The immutable native disclosure mode for newly recorded private agreements. */
export const PRIVATE_FINGERPRINT_NATIVE_MODE = "private-fingerprint-v1" as const;
export const LEGACY_NATIVE_MODE = "legacy" as const;
export type TenantNativeMode =
  | typeof PRIVATE_FINGERPRINT_NATIVE_MODE
  | typeof LEGACY_NATIVE_MODE;

export const PRIVATE_AGREEMENT_FINGERPRINT_FORMAT =
  "signudoc.private-agreement-fingerprint.v1";
export type PrivateFingerprintSnapshot = { fingerprint: string };

const digest = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");

function invalid(message: string): never {
  throw new TenantError("mismatch", message, 409);
}

function normalizedIssuer(issuer: string): string {
  if (!/^0x[a-f\d]{40}$/i.test(issuer)) {
    return invalid("The agreement's recorded Dual owner is not a wallet address.");
  }
  return issuer.toLowerCase();
}

function saltHex(salt: Uint8Array): string {
  if (salt.length !== 32) {
    return invalid("The agreement's private fingerprint salt is unusable.");
  }
  return Buffer.from(salt).toString("hex");
}

/**
 * Reject malformed proof input before deriving a public fingerprint. The
 * private v2 snapshot is intentionally retained only in SignuDoc's journal
 * and a holder proof; Dual sees this function's one opaque result.
 */
function checkedSnapshot(snapshot: StageSnapshot): Record<string, string> {
  if (!isPlainObject(snapshot) || (snapshot as { schema?: unknown }).schema !== TENANT_V2_SNAPSHOT_SCHEMA) {
    return invalid("The holder proof does not contain a private v2 agreement snapshot.");
  }
  const record = snapshot as Record<string, unknown>;
  const keys = snapshotKeysOf(record);
  if (
    Object.keys(snapshot).length !== keys.length ||
    keys.some((key) => typeof record[key] !== "string") ||
    Object.keys(record).some((key) => !keys.includes(key))
  ) {
    return invalid("The holder proof's private snapshot has unexpected fields.");
  }
  return Object.fromEntries(keys.map((key) => [key, record[key] as string]));
}

/**
 * The sole public value for a private agreement stage.  The mode's salt is
 * retained in the database, never in a template, action, object attribute or
 * prepare request.  `snapshot` is the full pre-existing private v2 stage
 * commitment, so lifecycle semantics remain unchanged without becoming a
 * public claim oracle.
 */
export function privateAgreementFingerprint(input: {
  issuer: string;
  network?: "mainnet" | "sandbox";
  salt: Uint8Array;
  snapshot: StageSnapshot;
}): string {
  return digest({
    format: PRIVATE_AGREEMENT_FINGERPRINT_FORMAT,
    network: input.network === "mainnet" ? "Dual Mainnet" : "Dual Sandbox",
    issuer: normalizedIssuer(input.issuer),
    salt: saltHex(input.salt),
    snapshot: checkedSnapshot(input.snapshot),
  });
}

export function isPrivateFingerprintMode(value: unknown): value is typeof PRIVATE_FINGERPRINT_NATIVE_MODE {
  return value === PRIVATE_FINGERPRINT_NATIVE_MODE;
}

/** Map the journal's private snapshot to the exact native custom object. */
export function nativeSnapshotFor(
  agreement: Pick<TenantAgreement, "nativeMode" | "ownerAddress" | "privateFingerprintSalt">,
  snapshot: StageSnapshot,
  network: "mainnet" | "sandbox" = "sandbox",
): StageSnapshot {
  if (agreement.nativeMode === LEGACY_NATIVE_MODE) {
    if ("agreement_type" in snapshot) return invalid("The agreement type requires a private holder receipt.");
    return snapshot;
  }
  if (!isPrivateFingerprintMode(agreement.nativeMode)) {
    return invalid("This agreement uses a native disclosure mode this app does not know.");
  }
  if (!agreement.privateFingerprintSalt) {
    return invalid("The agreement's private fingerprint opening is missing.");
  }
  // `StageSnapshot` is the private journal shape. The cast confines the
  // public one-field projection to the native boundary.
  return {
    fingerprint: privateAgreementFingerprint({
      issuer: agreement.ownerAddress,
      network,
      salt: agreement.privateFingerprintSalt,
      snapshot,
    }),
  } as unknown as StageSnapshot;
}
