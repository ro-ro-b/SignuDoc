const receiptKind = "signudoc-demo-statement-v1";
const documentReceiptKind = "signudoc-document-v2";
export const hybridReceiptVersion = 3;
export const sandboxWorkspaceReceiptVersion = 4;
export const sandboxWorkspaceIssuerName = "Sandbox workspace";
export const hybridSignatureSuite = "ECDSA-P256-SHA256+ML-DSA-65";
export const classicalSignatureSuite = "ECDSA-P256-SHA256";
export const documentIssuer = "First Quote Studio";
export const legacyDocumentIssuer = "Wattle Creek Demo Bank";
export const documentReferencePattern = /^SDOC-[A-F0-9]{20}$/;
export const legacyReferencePattern = /^WCD-[A-F0-9]{20}$/;
export const issuerDocumentTypes = Object.freeze(
  /** @type {const} */ ([
    "certificate",
    "invoice",
    "employment-letter",
    "inspection-report",
    "insurance-document",
    "other",
    "bank-statement",
    "student-transcript",
    "artwork-approval",
    "rental-condition",
    "construction-inspection",
    "image-licence",
    "insurance-claim",
    "product-recall",
    "art-certificate",
  ]),
);

export const issuerDocumentLabels = Object.freeze({
  "art-certificate": "Art certificate",
  "artwork-approval": "Artwork approval",
  "bank-statement": "Bank statement",
  certificate: "Certificate",
  "construction-inspection": "Construction inspection",
  invoice: "Invoice",
  "employment-letter": "Employment letter",
  "image-licence": "Image licence",
  "inspection-report": "Inspection report",
  "insurance-claim": "Insurance claim",
  "insurance-document": "Insurance document",
  "product-recall": "Product recall",
  "rental-condition": "Rental condition",
  "student-transcript": "Student transcript",
  other: "Other",
});

const encoder = new TextEncoder();
const hex256 = /^[a-f0-9]{64}$/;
function decodeBase64(encoded) {
  return Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
}

export async function sha256(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/** @typedef {{organizationId: string, wallet: string}} SandboxWorkspace */
 /** @typedef {{issuer: string, reference: string, fileSha256: string, documentType?: string, receiptVersion?: number, signatureSuite?: string, postQuantumPublicKey?: string, sandboxWorkspace?: SandboxWorkspace}} ReceiptPayload */
/** @typedef {ReceiptPayload & {signature: string, postQuantumSignature?: string}} ReceiptProof */

/** @param {ReceiptPayload} proof */
function receiptFields({ issuer, reference, documentType, fileSha256 }) {
  if (documentType !== undefined) {
    return [documentReceiptKind, issuer, reference, documentType, fileSha256];
  }
  return [receiptKind, issuer, reference, fileSha256];
}

const legacyFields = [
  "issuer",
  "reference",
  "fileSha256",
  "documentType",
  "signature",
];
const hybridFields = [
  ...legacyFields,
  "receiptVersion",
  "signatureSuite",
  "postQuantumPublicKey",
  "postQuantumSignature",
];

/** @param {ReceiptPayload} proof */
export function validSandboxWorkspaceBinding(proof) {
  const workspace = proof?.sandboxWorkspace;
  return (
    proof?.receiptVersion === sandboxWorkspaceReceiptVersion &&
    proof.issuer === sandboxWorkspaceIssuerName &&
    typeof proof.documentType === "string" &&
    !!workspace &&
    typeof workspace === "object" &&
    Object.keys(workspace).length === 2 &&
    typeof workspace.organizationId === "string" &&
    /^[a-f0-9]{24}$/.test(workspace.organizationId) &&
    typeof workspace.wallet === "string" &&
    /^0x[a-f0-9]{40}$/.test(workspace.wallet)
  );
}

/** @param {ReceiptPayload} proof @param {string} [key] */
function signedFields(proof, key) {
  const fields = receiptFields(proof);
  if (!Object.hasOwn(proof, "receiptVersion")) {
    if (Object.keys(proof).some((field) => !legacyFields.includes(field)))
      throw new Error("Unexpected fields on a legacy issuance receipt");
    return fields;
  }
  const workspaceBound = validSandboxWorkspaceBinding(proof);
  if (
    (proof.receiptVersion !== hybridReceiptVersion && !workspaceBound) ||
    (Object.hasOwn(proof, "sandboxWorkspace") && !workspaceBound) ||
    proof.signatureSuite !== hybridSignatureSuite ||
    !proof.postQuantumPublicKey ||
    !key
  )
    throw new Error("Unsupported or incomplete issuance signature suite");
  // Both algorithms sign the identical domain, suite, public keys and document
  // fields. A hybrid signature cannot be reused on a legacy transcript.
  return [
    "signudoc-issued-receipt",
    proof.receiptVersion,
    hybridSignatureSuite,
    key,
    proof.postQuantumPublicKey,
    ...fields,
    ...(workspaceBound
      ? [
          "dual-sandbox",
          proof.sandboxWorkspace.organizationId,
          proof.sandboxWorkspace.wallet,
        ]
      : []),
  ];
}

/** @param {ReceiptPayload} proof @param {string} [key] */
export function receiptPayload(proof, key) {
  return encoder.encode(JSON.stringify(signedFields(proof, key)));
}

/** @param {string} key @param {ReceiptProof} proof */
export async function receiptFingerprint(key, proof) {
  const fields = signedFields(proof, key);
  if (Object.hasOwn(proof, "receiptVersion")) {
    if (!proof.signature || !proof.postQuantumSignature)
      throw new Error("Missing issuance signature");
    return sha256(
      encoder.encode(
        JSON.stringify([
          "signudoc-issued-receipt-fingerprint",
          ...fields,
          proof.signature,
          proof.postQuantumSignature,
        ]),
      ),
    );
  }
  const [kind, ...legacy] = fields;
  return sha256(
    encoder.encode(JSON.stringify([kind, key, ...legacy, proof.signature])),
  );
}

function canonicalBase64(value, byteLength) {
  if (
    typeof value !== "string" ||
    value.length !== 4 * Math.ceil(byteLength / 3)
  )
    return null;
  const bytes = decodeBase64(value);
  if (
    bytes.length !== byteLength ||
    btoa(String.fromCharCode(...bytes)) !== value
  )
    return null;
  return bytes;
}

/** @param {string} key @param {ReceiptProof} proof @param {string} expectedIssuer */
export async function verifyReceipt(
  key,
  proof,
  expectedIssuer = documentIssuer,
) {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return false;
  const hybrid = Object.hasOwn(proof, "receiptVersion");
  const allowed = validSandboxWorkspaceBinding(proof)
    ? [...hybridFields, "sandboxWorkspace"]
    : hybrid
      ? hybridFields
      : legacyFields;
  if (Object.keys(proof).some((field) => !allowed.includes(field)))
    return false;
  const identityMatches =
    proof.documentType === undefined
      ? proof.issuer === legacyDocumentIssuer &&
        legacyReferencePattern.test(proof.reference)
      : proof.issuer === expectedIssuer &&
        documentReferencePattern.test(proof.reference) &&
        issuerDocumentTypes.some((type) => type === proof.documentType);
  if (
    !identityMatches ||
    typeof proof.reference !== "string" ||
    typeof proof.fileSha256 !== "string" ||
    !hex256.test(proof.fileSha256)
  )
    return false;

  try {
    const classicalKey = hybrid ? canonicalBase64(key, 91) : decodeBase64(key);
    const classicalSignature = hybrid
      ? canonicalBase64(proof.signature, 64)
      : decodeBase64(proof.signature);
    if (!classicalKey || !classicalSignature) return false;
    const pqKey = hybrid
      ? canonicalBase64(proof.postQuantumPublicKey, 1952)
      : null;
    const pqSignature = hybrid
      ? canonicalBase64(proof.postQuantumSignature, 3309)
      : null;
    if (hybrid && (!pqKey || !pqSignature)) return false;
    const message = receiptPayload(proof, key);
    const publicKey = await crypto.subtle.importKey(
      "spki",
      classicalKey,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      classicalSignature,
      message,
    );
    if (!valid || !hybrid) return valid;
    const { verify } = await import("../pqc/ml-dsa-65.mjs");
    return verify(pqSignature, message, pqKey);
  } catch {
    return false;
  }
}

/** @param {Uint8Array} bytes */
export function readVerificationReferences(bytes) {
  const contents = new TextDecoder("latin1").decode(bytes);
  if (!contents.slice(0, 1024).includes("%PDF-")) return new Set();

  const references = new Set();
  for (const [reference] of contents.matchAll(
    /(?<![A-Za-z0-9])(?:WCD|SDOC)-[A-F0-9]{20}(?![A-Za-z0-9])/g,
  )) {
    references.add(reference);
  }
  for (const [reference] of contents.matchAll(
    /(?:\0W\0C\0D|\0S\0D\0O\0C)\0-(?:\0[A-F0-9]){20}(?!\0[A-Za-z0-9])/g,
  )) {
    references.add(reference.replaceAll("\0", ""));
  }
  for (const [, hex] of contents.matchAll(
    /<\s*((?:FEFF)?(?:005700430044002D|00530044004F0043002D)(?:003[0-9]|004[1-6]){20}|(?:5743442D|53444F432D)(?:3[0-9]|4[1-6]){20})\s*>/gi,
  )) {
    const reference = hex
      .replace(/^FEFF/i, "")
      .replace(/([0-9a-f]{2})/gi, (_, code) =>
        code === "00" ? "" : String.fromCharCode(Number.parseInt(code, 16)),
      );
    references.add(reference);
  }
  return references;
}
