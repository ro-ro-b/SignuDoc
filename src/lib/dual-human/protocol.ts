import path from "node:path";

import { readEnv, type EnvSource } from "../utils/env.ts";

// Dual single-agreement mode: one agreement, named by DUAL_HUMAN_REF, is
// bound to one Dual Sandbox object. Everything else the app does is
// untouched, and with DUAL_HUMAN_REF unset this module does nothing at all.
//
// Nothing here can be configured to point somewhere else: the origin, the
// routes and the snapshot contract are constants.

/** The only host this app reads Dual state from. Public GETs, nothing else. */
export const DUAL_SANDBOX_ORIGIN = "https://api-sandbox.dual.network";

/** The organisation the dedicated issuer wallet signs in to (operator side). */
export const DUAL_ORGANIZATION_ID = "6aafb4630b597dfef445a99b";

/** The frozen public snapshot contract: only these eight string properties. */
export const DUAL_SNAPSHOT_SCHEMA = "dual-agreement-proof-v1";
export const DUAL_SNAPSHOT_KEYS = [
  "schema",
  "business_ref",
  "stage",
  "source_sha256",
  "manifest_sha256",
  "supplier_sha256",
  "buyer_sha256",
  "final_sha256",
] as const;
export const DUAL_HASH_KEYS = [
  "source_sha256",
  "manifest_sha256",
  "supplier_sha256",
  "buyer_sha256",
  "final_sha256",
] as const;
export const DUAL_STAGES = [
  "issued",
  "supplier_attested",
  "buyer_attested",
  "completed",
] as const;

export type DualStage = (typeof DUAL_STAGES)[number];
export type DualHashKey = (typeof DUAL_HASH_KEYS)[number];
export type DualSnapshot = Record<(typeof DUAL_SNAPSHOT_KEYS)[number], string>;

/** The hashes each stage carries. Every later stage keeps the earlier ones. */
export const DUAL_STAGE_HASHES: Record<DualStage, readonly DualHashKey[]> = {
  issued: ["source_sha256", "manifest_sha256"],
  supplier_attested: ["source_sha256", "manifest_sha256", "supplier_sha256"],
  buyer_attested: [
    "source_sha256",
    "manifest_sha256",
    "supplier_sha256",
    "buyer_sha256",
  ],
  completed: [...DUAL_HASH_KEYS],
};

export const DUAL_OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/;
export const DUAL_ACTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const DUAL_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
export const HEX64_PATTERN = /^[0-9a-f]{64}$/;

/** What DUAL_HUMAN_REF must look like. It becomes the snapshot's business_ref. */
export const DUAL_HUMAN_REF_PATTERN = /^DV-HUMAN-[0-9]{8}-[A-Z]$/;
export const DUAL_HUMAN_TITLE_PREFIX = "Dual Sandbox guest agreement ";

/** The two signers of the agreement, in signing order. */
export const DUAL_HUMAN_SLOTS = ["supplier", "buyer"] as const;
export type DualHumanSlot = (typeof DUAL_HUMAN_SLOTS)[number];

/** The exact envelope title that opts one agreement in. */
export function dualHumanTitle(businessRef: string): string {
  return `${DUAL_HUMAN_TITLE_PREFIX}${businessRef}`;
}

/**
 * True for any title in the family this mode owns while it is switched on.
 * A near miss of the exact title is refused at send instead of going out as
 * an ordinary envelope.
 */
export function isDualHumanFamilyTitle(title: string): boolean {
  return title
    .trim()
    .toLowerCase()
    .startsWith(DUAL_HUMAN_TITLE_PREFIX.trim().toLowerCase());
}

export type DualHumanMode =
  | { state: "off" }
  | { problem: string; state: "invalid" }
  | {
      businessRef: string;
      ceremonyDir: string;
      state: "on";
      title: string;
    };

/**
 * Reads the opt-in. DUAL_HUMAN_REF unset: off, and the app behaves exactly
 * as it does without this module. Set but unusable: invalid, which refuses
 * the agreement's own envelope and leaves every other envelope alone.
 */
export function readDualHumanMode(env: EnvSource = process.env): DualHumanMode {
  const businessRef = readEnv(env, "DUAL_HUMAN_REF");

  if (!businessRef) {
    return { state: "off" };
  }

  if (!DUAL_HUMAN_REF_PATTERN.test(businessRef)) {
    return {
      problem: "DUAL_HUMAN_REF must look like DV-HUMAN-20261117-B.",
      state: "invalid",
    };
  }

  const ceremonyDir = readEnv(env, "DUAL_CEREMONY_DIR");

  if (!ceremonyDir || !path.isAbsolute(ceremonyDir)) {
    return {
      problem:
        "DUAL_CEREMONY_DIR must be the absolute path of the private ceremony directory.",
      state: "invalid",
    };
  }

  return {
    businessRef,
    ceremonyDir: path.resolve(/*turbopackIgnore: true*/ ceremonyDir),
    state: "on",
    title: dualHumanTitle(businessRef),
  };
}

/** A refusal of this mode, with the HTTP status the calling route answers. */
export class DualHumanError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 409) {
    super(message);
    this.name = "DualHumanError";
    this.code = code;
    this.statusCode = statusCode;
  }
}
