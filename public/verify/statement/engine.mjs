import { verifyCurrentStatus } from "./document-status.mjs";
import { issuerKey, receipt, sandboxAnchor } from "./evidence.mjs";
import { detectIssuanceFileType } from "./file-type.mjs";
import {
  findReviewedIssuer,
  isReviewedIssuer,
  mainnetNetwork,
  sameIssuerWallet,
  sandboxNetwork,
  sandboxWallet,
} from "./issuer-directory.mjs";
import { ISSUANCE_MAX_FILE_BYTES } from "./file-limits.mjs";
import {
  checkIssuerAuthorisation,
  unverifiedIssuer,
} from "./issuer-identity.mjs";
import {
  classicalSignatureSuite,
  documentIssuer,
  documentReferencePattern,
  hybridSignatureSuite,
  legacyDocumentIssuer,
  legacyReferencePattern,
  readVerificationReferences,
  receiptFingerprint,
  sandboxWorkspaceIssuerName,
  sha256,
  validSandboxWorkspaceBinding,
  verifyReceipt,
} from "./receipt.mjs";

const encoder = new TextEncoder();
const sandboxOrigin = "https://api-sandbox.dual.network";
const mainnetOrigin = "https://api.dual.network";
const signuDocSandboxOrigin = "https://icbmatrix-signudoc-sandbox.vercel.app";
const bundledPublisher = {
  name: "Dual Example Organization",
  actor: sandboxAnchor.actor,
  owner: sandboxAnchor.owner,
};
const sandboxPublisher = {
  name: documentIssuer,
  actor: sandboxWallet,
  owner: sandboxWallet,
};
const sha256Pattern = /^[a-f0-9]{64}$/;
const id = /^[a-f0-9]{24}$/;
const address = /^0x[a-f0-9]{40}$/i;
const stateHash = /^0x[a-f0-9]{64}$/i;

function readbackLinks(anchor, network) {
  const mainnet = network === mainnetNetwork;
  if (
    !anchor ||
    (mainnet
      ? anchor.network !== mainnetNetwork
      : anchor.network !== undefined && anchor.network !== sandboxNetwork) ||
    !id.test(anchor.objectId) ||
    !id.test(anchor.actionId) ||
    !id.test(anchor.templateId) ||
    !address.test(anchor.owner) ||
    !address.test(anchor.actor) ||
    typeof anchor.issuedAt !== "string" ||
    !Number.isFinite(Date.parse(anchor.issuedAt))
  )
    return null;

  const dualOrigin = mainnet ? mainnetOrigin : sandboxOrigin;
  const objectUrl = `${dualOrigin}/public/objects/${anchor.objectId}`;
  return {
    network,
    objectId: anchor.objectId,
    actionId: anchor.actionId,
    issuedAt: anchor.issuedAt,
    objectUrl,
    explorerUrl: `https://explorer.dual.network/objects/${anchor.objectId}${mainnet ? "" : "?platform=sandbox"}`,
    actionUrl: `${dualOrigin}/public/action-logs?id=${anchor.actionId}&limit=1`,
  };
}

function anonymousGet(endpoint, fetchPublic, timeoutMs = 8000) {
  return fetchPublic(endpoint, {
    cache: "no-store",
    credentials: "omit",
    method: "GET",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function isJson(response) {
  return response.headers.get("content-type")?.includes("application/json");
}

async function readPublic(url, fetchPublic, timeoutMs = 8000) {
  const endpoint = new URL(url);
  endpoint.searchParams.set("_cb", crypto.randomUUID());
  const response = await anonymousGet(endpoint, fetchPublic, timeoutMs);
  if (!response.ok || !isJson(response)) {
    throw new Error("Dual readback unavailable");
  }
  return response.json();
}

async function lookupIssuance(reference, fetchPublic, origin, network) {
  const endpoint = new URL(`/api/verify/statement/${reference}`, origin);
  if (network === mainnetNetwork)
    endpoint.searchParams.set("network", "mainnet");
  const response = await anonymousGet(endpoint, fetchPublic);
  if (response.status === 404) return null;
  if (!response.ok || !isJson(response)) {
    throw new Error("Document receipt lookup unavailable");
  }
  const evidence = await response.json();
  if (!evidence?.key || !evidence.proof || !evidence.anchor) {
    throw new Error("Document receipt lookup incomplete");
  }
  return evidence;
}

async function confirmIssuance(
  anchor,
  record,
  publisher,
  fingerprint,
  fetchPublic,
) {
  const [object, actionPage, history] = await Promise.all([
    readPublic(record.objectUrl, fetchPublic),
    readPublic(record.actionUrl, fetchPublic),
    readPublic(
      `${record.objectUrl}/state-changes?limit=2&order=asc`,
      fetchPublic,
    ),
  ]);

  const keys = Object.keys(object?.custom ?? {})
    .sort()
    .join(",");
  const tracked = keys === "fingerprint,status_fingerprint";
  if (tracked && record.network === mainnetNetwork) return null;
  const custom = tracked
    ? { fingerprint, status_fingerprint: "" }
    : { fingerprint };
  const dataHash =
    "0x" + (await sha256(encoder.encode(JSON.stringify({ custom }))));
  const action = actionPage?.action_logs?.[0];
  const affected = action?.affected_objects?.[0];
  const changes = Array.isArray(history?.state_changes)
    ? history.state_changes.slice().sort((a, b) => a.next_nonce - b.next_nonce)
    : [];
  const change = changes[0];
  // Dual omits `to` on a mint to the publisher's own account.
  const recipient = action?.params?.to ?? action?.account;

  const verified =
    object?.id === anchor.objectId &&
    object.template_id === anchor.templateId &&
    sameIssuerWallet(object.owner, publisher.owner) &&
    Number.isSafeInteger(object.nonce) &&
    object.nonce >= 1 &&
    (tracked || object.nonce === 1) &&
    stateHash.test(object.state_hash) &&
    object.custom?.fingerprint === fingerprint &&
    (keys === "fingerprint" || tracked) &&
    actionPage.action_logs.length === 1 &&
    action?.id === anchor.actionId &&
    action.name === "mint" &&
    action.status === "completed" &&
    action.when_created === anchor.issuedAt &&
    sameIssuerWallet(action.account, publisher.actor) &&
    action.params?.template_id === anchor.templateId &&
    sameIssuerWallet(recipient, publisher.owner) &&
    action.params?.num === 1 &&
    action.params?.data_hash === dataHash &&
    action.affected_objects.length === 1 &&
    affected?.change_type === "create" &&
    affected.id === anchor.objectId &&
    affected.template_id === anchor.templateId &&
    stateHash.test(affected.next_state_hash) &&
    (object.nonce !== 1 || affected.next_state_hash === object.state_hash) &&
    changes.length === Math.min(object.nonce, 2) &&
    id.test(change?.id) &&
    change.id === affected.state_change_id &&
    change.object_id === anchor.objectId &&
    change.action_id === anchor.actionId &&
    change.action_name === "mint" &&
    sameIssuerWallet(change.current_owner, publisher.owner) &&
    change.prev_nonce === 0 &&
    change.next_nonce === 1 &&
    change.next_state_hash === affected.next_state_hash;
  return verified ? { object, changes } : null;
}

/** @param {string} status @param {string} [reason] */
function missingIssuance(status, reason) {
  return {
    status,
    ...(reason && { reason }),
    documentStatus: { status: "unavailable" },
    issuerIdentity: unverifiedIssuer(
      "Issuer identity requires a matching file and a confirmed Dual issuance record.",
    ),
  };
}

async function checkIssuance(
  fileSha256,
  reference,
  issuance,
  fetchPublic,
  now,
  includeFingerprints,
) {
  const {
    evidence: { key, proof, anchor, issuerHeld },
    publisher,
    registration,
    bundled,
    sandboxWorkspace,
    receiptOrigin = signuDocSandboxOrigin,
    network = sandboxNetwork,
  } = issuance;
  const record = readbackLinks(anchor, network);
  const unavailable = {
    ...missingIssuance("unavailable"),
    issuerSignatureVerified: false,
  };
  const newDocument = documentReferencePattern.test(reference);
  const expectedIssuer = newDocument
    ? (registration?.name ?? (sandboxWorkspace ? sandboxWorkspaceIssuerName : documentIssuer))
    : legacyDocumentIssuer;
  if (
    !record ||
    !publisher ||
    (network === mainnetNetwork &&
      (issuerHeld !== true || proof.signatureSuite !== hybridSignatureSuite)) ||
    !sameIssuerWallet(anchor.actor, publisher.actor) ||
    !sameIssuerWallet(anchor.owner, publisher.owner) ||
    proof.reference !== reference ||
    !(await verifyReceipt(key, proof, expectedIssuer))
  )
    return unavailable;

  const fingerprint = await receiptFingerprint(key, proof);
  const confirmed = await confirmIssuance(
    anchor,
    record,
    publisher,
    fingerprint,
    fetchPublic,
  );
  if (!confirmed) return unavailable;
  const fileMatches = fileSha256 === proof.fileSha256;
  const documentType = newDocument ? proof.documentType : "bank-statement";
  const [issuerIdentity, documentStatus] = await Promise.all([
    fileMatches
      ? identityForIssuance(
          { registration, bundled, sandboxWorkspace, issuedAt: record.issuedAt, now },
          fetchPublic,
        )
      : unverifiedIssuer(
          "This file differs from the copy recorded at issuance.",
        ),
    !fileMatches
      ? { status: "unavailable" }
      : network === mainnetNetwork
        ? { status: "not_tracked" }
        : verifyCurrentStatus({
            reference,
            anchor,
            fingerprint,
            ...confirmed,
            loadStatus: (ref) =>
              readPublic(
                new URL(
                  `/api/verify/statement/${ref}/status`,
                  receiptOrigin,
                ),
                fetchPublic,
                25000,
              ),
            loadAction: (actionId) =>
              readPublic(
                `${sandboxOrigin}/public/action-logs?id=${actionId}&limit=1`,
                fetchPublic,
              ),
          }),
  ]);
  return {
    issuer: proof.issuer,
    publisher: publisher.name,
    reference,
    documentType,
    status: fileMatches ? "verified" : "changed",
    ...(includeFingerprints && {
      fileSha256,
      issuedFileSha256: proof.fileSha256,
    }),
    record,
    issuerSignatureVerified: fileMatches,
    receiptSignatureSuite: proof.signatureSuite ?? classicalSignatureSuite,
    issuerIdentity,
    documentStatus,
  };
}

/** @returns {Promise<import("./issuer-identity.mjs").IssuerIdentity>} */
async function identityForIssuance(
  { registration, bundled, sandboxWorkspace, issuedAt, now },
  fetchPublic,
) {
  if (registration) {
    return checkIssuerAuthorisation(
      registration,
      { issuedAt, now },
      fetchPublic,
    );
  }
  if (sandboxWorkspace) {
    return {
      status: "demo",
      reason:
        "This publishing wallet issued the file on Dual Sandbox. The workspace’s legal identity has not been reviewed.",
      name: sandboxWorkspaceIssuerName,
      network: sandboxNetwork,
      wallet: sandboxWorkspace.wallet,
      issuedAt,
    };
  }
  if (bundled) {
    return {
      status: "demo",
      reason:
        "The bundled statement uses a fictional bank and a dedicated demonstration account.",
      name: legacyDocumentIssuer,
      network: sandboxNetwork,
      issuedAt,
    };
  }
  return unverifiedIssuer(
    "No reviewed issuer identity covers this issuing name and account.",
  );
}

async function verifyDigest(
  reference,
  fileSha256,
  findIssuance,
  fetchPublic,
  now,
  { requireIssuerHeld = false, includeFingerprints = false } = {},
) {
  if (
    typeof reference !== "string" ||
    (!legacyReferencePattern.test(reference) &&
      !documentReferencePattern.test(reference)) ||
    typeof fileSha256 !== "string" ||
    !sha256Pattern.test(fileSha256)
  ) {
    return missingIssuance("unknown");
  }
  try {
    const issuance = await findIssuance(reference);
    if (
      !issuance ||
      (requireIssuerHeld && issuance.evidence.issuerHeld !== true)
    )
      return missingIssuance("unknown");
    return await checkIssuance(
      fileSha256,
      reference,
      issuance,
      fetchPublic,
      now,
      includeFingerprints,
    );
  } catch {
    return missingIssuance("unavailable");
  }
}

function createVerifier(
  findIssuance,
  fetchPublic,
  now,
  { expectedReference = undefined, includeFingerprints = false } = {},
) {
  return async (file) => {
    if (!file || file.size > ISSUANCE_MAX_FILE_BYTES || file.size === 0) {
      return missingIssuance("unknown");
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const fileType = detectIssuanceFileType(bytes);
      if (!fileType) return missingIssuance("unknown", "unsupported-file");

      const references =
        fileType === "application/pdf"
          ? readVerificationReferences(bytes)
          : null;
      if (references && references.size > 1) return missingIssuance("unknown");
      const embedded = references?.values().next().value;
      if (embedded && expectedReference && embedded !== expectedReference)
        return missingIssuance("wrong-document");
      const reference = embedded ?? expectedReference;
      if (
        !reference ||
        (!embedded && !documentReferencePattern.test(reference))
      )
        return missingIssuance("unknown", "reference-required");
      return await verifyDigest(
        reference,
        await sha256(bytes),
        findIssuance,
        fetchPublic,
        now,
        { requireIssuerHeld: !embedded, includeFingerprints },
      );
    } catch {
      return missingIssuance("unavailable");
    }
  };
}

export function createStatementVerifier(evidence, fetchPublic = fetch) {
  // For an explicitly supplied bundled fixture (including simulated Dual reads).
  return createVerifier(
    (reference) =>
      reference === evidence.proof.reference
        ? { evidence, publisher: { ...evidence.anchor } }
        : null,
    fetchPublic,
  );
}

function validateReceiptOrigin(value) {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.origin !== value
  )
    throw new Error("Receipt origin unavailable");
  return url.origin;
}

async function findPublishedIssuance(
  reference,
  fetchPublic,
  { entries, network = sandboxNetwork, receiptOrigin },
) {
  if (network === mainnetNetwork) {
    if (!documentReferencePattern.test(reference)) return null;
    const evidence = await lookupIssuance(
      reference,
      fetchPublic,
      validateReceiptOrigin(receiptOrigin),
      network,
    );
    if (!evidence) return null;
    const { registration, anchor, proof } = evidence;
    if (
      !isReviewedIssuer(registration) ||
      registration.network !== network ||
      registration.organizationId !== anchor.organizationId ||
      registration.name !== proof.issuer ||
      Object.hasOwn(proof, "sandboxWorkspace")
    )
      throw new Error("Mainnet issuer registration unavailable");
    return {
      evidence,
      network,
      registration,
      publisher: {
        name: registration.name,
        actor: registration.wallet,
        owner: registration.wallet,
      },
    };
  }
  if (network !== sandboxNetwork) return null;
  if (reference === receipt.reference) {
    return {
      evidence: { key: issuerKey, proof: receipt, anchor: sandboxAnchor },
      publisher: bundledPublisher,
      bundled: true,
    };
  }
  const origin = receiptOrigin === undefined
    ? signuDocSandboxOrigin
    : validateReceiptOrigin(receiptOrigin);
  const evidence = await lookupIssuance(reference, fetchPublic, origin, network);
  if (!evidence) return null;
  if (legacyReferencePattern.test(reference)) {
    return { evidence, publisher: sandboxPublisher, receiptOrigin: origin };
  }
  const { proof, anchor } = evidence;
  if (Object.hasOwn(proof, "sandboxWorkspace")) {
    if (
      !validSandboxWorkspaceBinding(proof) ||
      anchor.network !== sandboxNetwork ||
      anchor.organizationId !== proof.sandboxWorkspace.organizationId
    )
      throw new Error("Sandbox workspace binding unavailable");
    const sandboxWorkspace = proof.sandboxWorkspace;
    return {
      evidence,
      sandboxWorkspace,
      receiptOrigin: origin,
      publisher: {
        name: sandboxWorkspaceIssuerName,
        actor: sandboxWorkspace.wallet,
        owner: sandboxWorkspace.wallet,
      },
    };
  }
  const registration = findReviewedIssuer(
    evidence.proof.issuer,
    sandboxNetwork,
    entries,
  );
  const publisher = registration
    ? {
        name: registration.name,
        actor: registration.wallet,
        owner: registration.wallet,
      }
    : evidence.proof.issuer === documentIssuer
      ? sandboxPublisher
      : null;
  return { evidence, publisher, registration, receiptOrigin: origin };
}

/** @typedef {{entries?: readonly import("./issuer-directory.mjs").ReviewedIssuer[], now?: number, expectedReference?: string, network?: "dual-mainnet" | "dual-sandbox", receiptOrigin?: string}} IssuerPolicy */

/** @param {IssuerPolicy & {includeFingerprints?: boolean}} policy */
export function verifyDocument(file, fetchPublic = fetch, policy = {}) {
  return createVerifier(
    (reference) => findPublishedIssuance(reference, fetchPublic, policy),
    fetchPublic,
    policy.now,
    policy,
  )(file);
}

export { verifyDocument as verifyStatement };

/** @param {IssuerPolicy} policy */
export function verifyIssuedDocumentDigest(
  reference,
  fileSha256,
  fetchPublic = fetch,
  policy = {},
) {
  return verifyDigest(
    reference,
    fileSha256,
    (expected) => findPublishedIssuance(expected, fetchPublic, policy),
    fetchPublic,
    policy.now,
  );
}
