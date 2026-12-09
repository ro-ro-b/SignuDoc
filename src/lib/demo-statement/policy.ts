import { signuDocAppLinks } from "../signudoc-app-links.ts";
import {
  documentIssuer,
  documentReferencePattern,
  issuerDocumentTypes,
} from "../../../public/verify/statement/receipt.mjs";
import { DUAL_ID_PATTERN } from "../dual-workspace/protocol.ts";

export const DEMO_STATEMENT_ORGANIZATION = "6b016ba5de2e8c6516d96350";
export const DEMO_STATEMENT_OWNER =
  "0xb640a563bb2c436daf2401485e17223c1dd36e87";
export const DEMO_STATEMENT_VERIFIER_ORIGIN =
  "https://signudoc-statement-check.vercel.app";
const ISSUANCE_SANDBOX_ORIGIN =
  "https://signudoc-issuance-sandbox.vercel.app";
const ISSUANCE_MAINNET_ORIGIN =
  "https://signudoc-issuance-mainnet.vercel.app";

export function documentVerificationPath(
  reference?: string,
  network: "sandbox" | "mainnet" = "sandbox",
) {
  const params = new URLSearchParams();
  if (reference) params.set("reference", reference);
  if (network === "mainnet") params.set("network", "mainnet");
  return `/verify/statement/index.html${params.size ? `?${params}` : ""}`;
}

export function documentVerificationUrl(
  reference?: string,
  origin?: string | null,
  network: "sandbox" | "mainnet" = "sandbox",
) {
  return new URL(
    documentVerificationPath(reference, network),
    origin ?? (network === "mainnet"
      ? ISSUANCE_MAINNET_ORIGIN
      : signuDocAppLinks().issuance ?? ISSUANCE_SANDBOX_ORIGIN),
  ).href;
}

export function publicDocumentCheckerOrigin(origin: string | null) {
  return origin &&
    (origin === DEMO_STATEMENT_VERIFIER_ORIGIN ||
      origin === ISSUANCE_SANDBOX_ORIGIN ||
      origin === signuDocAppLinks().issuance)
    ? origin
    : undefined;
}
export const DEMO_STATEMENT_ISSUER = "Wattle Creek Demo Bank";
export const DEMO_STATEMENT_REFERENCE = /^WCD-[A-F0-9]{20}$/;
export const DEMO_STATEMENT_MAX_BALANCE_CENTS = 100_000_000;
export const DOCUMENT_ISSUER = documentIssuer;
export const DOCUMENT_REFERENCE = documentReferencePattern;
export const DOCUMENT_DASHBOARD_LIMIT = 100;
export const DOCUMENT_TYPES = issuerDocumentTypes;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];
export const DOCUMENT_MAX_PDF_BYTES = 2 * 1024 * 1024;
export const DOCUMENT_MAX_ISSUED_BYTES = DOCUMENT_MAX_PDF_BYTES + 64 * 1024;
export const DOCUMENT_MAX_BASE64_BYTES =
  4 * Math.ceil(DOCUMENT_MAX_PDF_BYTES / 3);

export type DocumentDualReferences = {
  objectId: string;
  actionId: string;
  templateId: string;
  receiptFingerprint: string;
};

const receiptFingerprintPattern = /^[a-f0-9]{64}$/;

export function readDocumentDualReferences(
  value: unknown,
): DocumentDualReferences | null {
  if (!value || typeof value !== "object") return null;
  const { objectId, actionId, templateId, receiptFingerprint } =
    value as Record<string, unknown>;
  if (
    typeof objectId !== "string" ||
    !DUAL_ID_PATTERN.test(objectId) ||
    typeof actionId !== "string" ||
    !DUAL_ID_PATTERN.test(actionId) ||
    typeof templateId !== "string" ||
    !DUAL_ID_PATTERN.test(templateId) ||
    typeof receiptFingerprint !== "string" ||
    !receiptFingerprintPattern.test(receiptFingerprint)
  ) {
    return null;
  }
  return { objectId, actionId, templateId, receiptFingerprint };
}

export function canIssueDemoStatement({
  network,
  organizationId,
  walletAddress,
}: {
  network?: string | null;
  organizationId?: string | null;
  walletAddress?: string | null;
}): boolean {
  return (
    network === "sandbox" &&
    organizationId === DEMO_STATEMENT_ORGANIZATION &&
    walletAddress?.toLowerCase() === DEMO_STATEMENT_OWNER
  );
}
