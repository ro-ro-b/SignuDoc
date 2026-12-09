import { sandboxAnchor } from "./evidence.mjs";
import { documentIssuer, legacyDocumentIssuer } from "./receipt.mjs";

export const sandboxNetwork = "dual-sandbox";
export const mainnetNetwork = "dual-mainnet";
export const sandboxWallet = "0xb640a563bb2c436daf2401485e17223c1dd36e87";
export const issuerScope = "document-issuance";
export const issuerDeclarationSchema = "signudoc-issuer-authorisation-v2";

/** @typedef {{name: string, id: string, url: string}} PublicRegister */
/**
 * @typedef {Object} ReviewedIssuer
 * @property {"demo" | "organisation"} kind
 * @property {"active" | "revoked"} status
 * @property {string} name
 * @property {string} network
 * @property {string} organizationId
 * @property {string} wallet
 * @property {string} domain
 * @property {string} validFrom
 * @property {string} validUntil
 * @property {PublicRegister} [register]
 * @property {string} [domainEvidenceUrl]
 * @property {string} [reviewedAt]
 */

// Admission is a reviewed code change. Check the legal name and identifier in
// the independent official register and the hostname against independent
// evidence associating it with that organisation. Check the organisation's
// authority over the declared wallet and review period. Re-review at expiry
// and record a revocation here if the independent evidence is withdrawn.
/** @type {ReviewedIssuer} */
export const sandboxIssuer = Object.freeze({
  kind: "demo",
  status: "active",
  name: documentIssuer,
  network: sandboxNetwork,
  organizationId: "6b016ba5de2e8c6516d96350",
  wallet: sandboxWallet,
  domain: "icbmatrix-signudoc-sandbox.vercel.app",
  validFrom: "2026-11-01T00:00:00.000Z",
  validUntil: "2027-12-01T00:00:00.000Z",
});

/** @type {readonly ReviewedIssuer[]} */
export const reviewedIssuers = Object.freeze([sandboxIssuer]);

const address = /^0x[a-f0-9]{40}$/i;
const organization = /^[a-f0-9]{24}$/;
const utcMilliseconds = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const hostnamePattern =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const normalizedName = (value) => value.normalize("NFKC").toLowerCase();

export function issuerTimestamp(value) {
  if (typeof value !== "string" || !utcMilliseconds.test(value)) return NaN;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && new Date(stamp).toISOString() === value
    ? stamp
    : NaN;
}

function canonicalHostname(value) {
  return (
    typeof value === "string" &&
    value.length <= 253 &&
    hostnamePattern.test(value) &&
    !value.split(".").some((label) => label.startsWith("xn--"))
  );
}

/** @returns {URL | null} */
function publicEvidenceUrl(value) {
  if (typeof value !== "string" || value !== value.trim()) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      canonicalHostname(url.hostname)
      ? url
      : null;
  } catch {
    return null;
  }
}

export function sameIssuerWallet(observed, expected) {
  return (
    typeof observed === "string" &&
    typeof expected === "string" &&
    address.test(observed) &&
    address.test(expected) &&
    observed.toLowerCase() === expected.toLowerCase()
  );
}

export function isReviewedIssuer(entry) {
  if (
    !entry ||
    !["demo", "organisation"].includes(entry.kind) ||
    !["active", "revoked"].includes(entry.status) ||
    typeof entry.name !== "string" ||
    !entry.name ||
    entry.name !== entry.name.trim() ||
    ![sandboxNetwork, mainnetNetwork].includes(entry.network) ||
    typeof entry.organizationId !== "string" ||
    !organization.test(entry.organizationId) ||
    typeof entry.wallet !== "string" ||
    !address.test(entry.wallet) ||
    entry.wallet !== entry.wallet.toLowerCase() ||
    !canonicalHostname(entry.domain) ||
    !(issuerTimestamp(entry.validFrom) < issuerTimestamp(entry.validUntil))
  ) {
    return false;
  }

  if (entry.kind === "demo") return true;
  const register = entry.register;
  const registerUrl = publicEvidenceUrl(register?.url);
  const domainEvidence = publicEvidenceUrl(entry.domainEvidenceUrl);
  return (
    ![documentIssuer, legacyDocumentIssuer].some(
      (fictionalName) =>
        normalizedName(fictionalName) === normalizedName(entry.name),
    ) &&
    !sameIssuerWallet(entry.wallet, sandboxWallet) &&
    !sameIssuerWallet(entry.wallet, sandboxAnchor.actor) &&
    Number.isFinite(issuerTimestamp(entry.reviewedAt)) &&
    issuerTimestamp(entry.reviewedAt) < issuerTimestamp(entry.validUntil) &&
    typeof register?.name === "string" &&
    register.name.trim().length > 0 &&
    typeof register.id === "string" &&
    register.id.trim().length > 0 &&
    !!registerUrl &&
    registerUrl.hostname !== entry.domain &&
    !!domainEvidence &&
    domainEvidence.hostname !== entry.domain
  );
}

/** @param {readonly ReviewedIssuer[]} entries */
export function findReviewedIssuer(name, network, entries = reviewedIssuers) {
  if (typeof name !== "string") return null;
  const normalized = normalizedName(name);
  const matches = entries.filter(
    (entry) =>
      entry?.network === network &&
      typeof entry.name === "string" &&
      normalizedName(entry.name) === normalized,
  );
  const entry = matches[0];
  return matches.length === 1 &&
    entry.name === name &&
    isReviewedIssuer(entry) &&
    entries.filter(
      (candidate) =>
        candidate?.network === network &&
        sameIssuerWallet(candidate.wallet, entry.wallet),
    ).length === 1
    ? entry
    : null;
}

/**
 * @param {{network: string, organizationId: string, wallet: string}} workspace
 * @param {readonly ReviewedIssuer[]} entries
 */
export function findWorkspaceIssuer(
  workspace,
  entries = reviewedIssuers,
  now = Date.now(),
) {
  const matches = entries.filter(
    (entry) =>
      entry?.network === workspace.network &&
      entry.organizationId === workspace.organizationId,
  );
  const entry = matches[0];
  return matches.length === 1 &&
    findReviewedIssuer(entry.name, workspace.network, entries) === entry &&
    entry.status === "active" &&
    sameIssuerWallet(workspace.wallet, entry.wallet) &&
    (entry.kind === "demo" || now >= issuerTimestamp(entry.reviewedAt)) &&
    now >= issuerTimestamp(entry.validFrom) &&
    now < issuerTimestamp(entry.validUntil)
    ? entry
    : null;
}
