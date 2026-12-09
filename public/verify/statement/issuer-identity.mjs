import {
  isReviewedIssuer,
  issuerDeclarationSchema,
  issuerScope,
  issuerTimestamp,
  mainnetNetwork,
  sameIssuerWallet,
} from "./issuer-directory.mjs";

export const issuerDeclarationPath = "/.well-known/signudoc-issuer.json";
const declarationMaxBytes = 16 * 1024;
const legacyIssuerDeclarationSchema = "signudoc-issuer-authorisation-v1";
const declarationKeys = Object.freeze([
  "schema",
  "issuer",
  "network",
  "wallet",
  "scope",
  "validFrom",
  "validUntil",
  "status",
]);

/** @typedef {import("./issuer-directory.mjs").ReviewedIssuer} ReviewedIssuer */
/**
 * @typedef {Object} IssuerIdentity
 * @property {"verified" | "demo" | "unverified" | "revoked" | "expired" | "unavailable"} status
 * @property {string} reason
 * @property {string} [name]
 * @property {string} [domain]
 * @property {string} [evidenceUrl]
 * @property {import("./issuer-directory.mjs").PublicRegister} [register]
 * @property {string} [domainEvidenceUrl]
 * @property {string} [network]
 * @property {string} [wallet]
 * @property {string} [scope]
 * @property {string} [issuedAt]
 * @property {string} [validFrom]
 * @property {string} [validUntil]
 */

/** @returns {IssuerIdentity} */
export function unverifiedIssuer(reason) {
  return { status: "unverified", reason };
}

function anchoredTimestamp(value) {
  if (typeof value !== "string") return NaN;
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(
    value,
  );
  return parts
    ? issuerTimestamp(`${parts[1]}.${(parts[2] ?? "").padEnd(3, "0")}Z`)
    : NaN;
}

async function readDeclaration(url, fetchPublic) {
  const response = await fetchPublic(url, {
    cache: "no-store",
    credentials: "omit",
    method: "GET",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(5000),
  });
  const mediaType = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (
    !response.ok ||
    response.redirected ||
    (response.url && response.url !== url.href) ||
    mediaType !== "application/json" ||
    !response.body ||
    Number(response.headers.get("content-length")) > declarationMaxBytes
  ) {
    throw new Error("Issuer declaration is unavailable");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let json = "";
  try {
    for (
      let chunk = await reader.read();
      !chunk.done;
      chunk = await reader.read()
    ) {
      bytes += chunk.value.byteLength;
      if (bytes > declarationMaxBytes) {
        void reader.cancel().catch(() => {});
        throw new Error("Issuer declaration is too large");
      }
      json += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

function hasDeclarationFields(declaration) {
  if (
    !declaration ||
    !declarationKeys.every((key) => Object.hasOwn(declaration, key))
  ) {
    return false;
  }
  const fieldCount = Object.keys(declaration).length;
  if (declaration.schema === issuerDeclarationSchema) {
    return fieldCount === declarationKeys.length;
  }
  if (declaration.schema !== legacyIssuerDeclarationSchema) return false;
  if (fieldCount === declarationKeys.length) return true;

  // A v1 list is legacy declaration metadata. Identity checks use the wallet,
  // issuing scope and dates for every supported receipt category.
  const types = declaration.documentTypes;
  return (
    fieldCount === declarationKeys.length + 1 &&
    Object.hasOwn(declaration, "documentTypes") &&
    Array.isArray(types) &&
    types.length > 0 &&
    new Set(types).size === types.length &&
    types.every((type) => typeof type === "string" && type.length > 0)
  );
}

function matchesDeclaration(declaration, entry) {
  return (
    hasDeclarationFields(declaration) &&
    declaration.issuer === entry.name &&
    declaration.network === entry.network &&
    sameIssuerWallet(declaration.wallet, entry.wallet) &&
    declaration.scope === issuerScope &&
    issuerTimestamp(declaration.validFrom) >=
      issuerTimestamp(entry.validFrom) &&
    issuerTimestamp(declaration.validUntil) <=
      issuerTimestamp(entry.validUntil) &&
    issuerTimestamp(declaration.validFrom) <
      issuerTimestamp(declaration.validUntil) &&
    ["active", "revoked"].includes(declaration.status)
  );
}

/**
 * Checks live authority for an independently reviewed registration. For a
 * public identity result call only after the exact receipt and Dual mint pass.
 * Omit issuedAt to check present authority before accepting a new issuance.
 * @param {ReviewedIssuer} entry
 * @param {{issuedAt?: string, now?: number}} criteria
 * @param {typeof fetch} fetchPublic
 * @returns {Promise<IssuerIdentity>}
 */
export async function checkIssuerAuthorisation(
  entry,
  { issuedAt, now },
  fetchPublic = fetch,
) {
  if (!isReviewedIssuer(entry)) {
    return unverifiedIssuer("A reviewed issuer registration is required.");
  }

  const currentTime = now ?? Date.now();
  const mintTime =
    issuedAt === undefined ? currentTime : anchoredTimestamp(issuedAt);
  if (
    !Number.isFinite(currentTime) ||
    !Number.isFinite(mintTime) ||
    mintTime > currentTime
  ) {
    return unverifiedIssuer(
      "The Dual mint time could not be used to check authority.",
    );
  }

  const mainnetDemo = entry.kind === "demo" && entry.network === mainnetNetwork;
  const url = new URL(`https://${entry.domain}${issuerDeclarationPath}`);
  const evidence = {
    name: entry.name,
    ...(!mainnetDemo && { domain: entry.domain, evidenceUrl: url.href }),
    ...(entry.kind === "organisation"
      ? { register: entry.register, domainEvidenceUrl: entry.domainEvidenceUrl }
      : {}),
    network: entry.network,
    wallet: entry.wallet,
    scope: issuerScope,
    ...(issuedAt ? { issuedAt } : {}),
    validFrom: entry.validFrom,
    validUntil: entry.validUntil,
  };
  if (entry.status === "revoked") {
    return {
      ...evidence,
      status: "revoked",
      reason: "The issuer registration was revoked.",
    };
  }
  if (currentTime >= issuerTimestamp(entry.validUntil)) {
    return {
      ...evidence,
      status: "expired",
      reason: "The reviewed issuer registration expired.",
    };
  }
  if (
    mintTime < issuerTimestamp(entry.validFrom) ||
    (entry.kind === "organisation" &&
      mintTime < issuerTimestamp(entry.reviewedAt))
  ) {
    return {
      ...evidence,
      status: "unverified",
      reason: "The issuer registration did not cover the Dual mint date.",
    };
  }

  if (mainnetDemo) {
    return {
      ...evidence,
      status: "demo",
      reason: "The enrolled Dual account issued a demonstration file.",
    };
  }

  let declaration;
  try {
    declaration = await readDeclaration(url, fetchPublic);
  } catch {
    return {
      ...evidence,
      status: "unavailable",
      reason: "The issuer domain could not provide its current authorisation.",
    };
  }
  if (!matchesDeclaration(declaration, entry)) {
    return {
      ...evidence,
      status: "unverified",
      reason:
        "The issuer domain declaration does not match the reviewed issuing authority.",
    };
  }

  const authority = {
    ...evidence,
    validFrom: declaration.validFrom,
    validUntil: declaration.validUntil,
  };
  if (declaration.status === "revoked") {
    return {
      ...authority,
      status: "revoked",
      reason: "The issuer domain revoked this wallet's authorisation.",
    };
  }
  if ((now ?? Date.now()) >= issuerTimestamp(declaration.validUntil)) {
    return {
      ...authority,
      status: "expired",
      reason: "The issuer domain authorisation expired.",
    };
  }
  if (mintTime < issuerTimestamp(declaration.validFrom)) {
    return {
      ...authority,
      status: "unverified",
      reason:
        "The issuer domain authorisation did not cover the Dual mint date.",
    };
  }

  return entry.kind === "demo"
    ? {
        ...authority,
        status: "demo",
        reason: "This is a demonstration issuer with a matching declaration.",
      }
    : {
        ...authority,
        status: "verified",
        reason:
          "The reviewed organisation's domain currently authorises this Dual wallet to issue documents and covered the Dual mint date.",
      };
}
