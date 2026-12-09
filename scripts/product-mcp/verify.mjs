import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import {
  checkAgainstDual,
  checkTenantFileSeal,
  recordProblems,
  receiptOrigin,
} from "../../public/verify/tenant/record-check.js";
import {
  canonicalJson,
  isPrivateRecord,
} from "../../public/verify/tenant/private-receipt-check.js";
import { VERDICT } from "../../public/verify/dual/lib/seal-check.js";
import { readLimitedBody } from "../../src/lib/utils/limited-body.ts";
import {
  readVersionStatus,
  versionStatusText,
} from "../../public/verify/tenant/version-status.js";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const paths =
  /^\/public\/(?:objects\/[a-f0-9]{24}(?:\/(?:state-changes|attributes))?|templates\/[a-f0-9]{24}|action-logs)$/;
const reference = /^SDT-[0-9A-Z]{12}$/;
export async function fileBytes(root, name, extension, limit) {
  if (
    !root ||
    !name ||
    basename(name) !== name ||
    /[\\/\x00-\x1f]/.test(name) ||
    !name.toLowerCase().endsWith(extension)
  )
    throw Error(
      "Choose a file name in the configured SignuDoc document folder.",
    );
  const f = await open(
    join(root, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => {
    throw Error(
      "The selected file is unavailable in the SignuDoc document folder.",
    );
  });
  try {
    const stat = await f.stat();
    if (!stat.isFile() || !stat.size || stat.size > limit)
      throw Error("The selected file has an unsupported size or type.");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await f.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) throw Error("The file changed during verification.");
      offset += bytesRead;
    }
    if ((await f.stat()).size !== bytes.length)
      throw Error("The file changed during verification.");
    return bytes;
  } finally {
    await f.close();
  }
}
async function json(url, options) {
  const response = await fetch(url, {
    ...options,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok)
    throw Error(
      "The issuer or the public network is unavailable. Verification is inconclusive.",
    );
  const bytes = await readLimitedBody(response, 1024 * 1024);
  if (!bytes) throw Error("The public result is too large to verify.");
  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function verifyLocalAgreement({
  root,
  site,
  pdf,
  holderReceipt,
  trustedReceiptSha256,
  publicReference,
  get = json,
}) {
  if (Boolean(holderReceipt) === Boolean(publicReference))
    throw Error(
      "Select either a holder receipt or a public agreement reference.",
    );
  const bytes = await fileBytes(root, pdf, ".pdf", 64 * 1024 * 1024);
  const fileSha256 = hash(bytes);
  const independentReceipt = trustedReceiptSha256 !== undefined;
  if (independentReceipt && (!holderReceipt || !/^[a-fA-F0-9]{64}$/.test(trustedReceiptSha256)))
    return { verified: false, status: "invalid_trusted_receipt_fingerprint" };
  let record;
  if (holderReceipt) {
    const receiptBytes = await fileBytes(root, holderReceipt, ".json", 1024 * 1024);
    if (independentReceipt && trustedReceiptSha256.toLowerCase() !== hash(receiptBytes))
      return { verified: false, status: "receipt_fingerprint_mismatch" };
    record = JSON.parse(receiptBytes.toString("utf8"));
    if (!isPrivateRecord(record) || recordProblems(record).length)
      return { verified: false, status: "invalid_holder_receipt" };
  } else {
    if (!reference.test(publicReference))
      throw Error("A valid public agreement reference is required.");
    record = await get(
      new URL("/api/dual-tenant/verify/" + publicReference, site),
    );
    if (
      record?.business_ref !== publicReference ||
      isPrivateRecord(record) ||
      recordProblems(record).length
    )
      return { verified: false, status: "record_mismatch" };
  }
  const origin = receiptOrigin(record);
  if (!origin) return { verified: false, status: "unknown_network" };
  if (holderReceipt && !independentReceipt) {
    const issuer = await get(new URL("/api/dual-tenant/verify/holder", site), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        objectId: record.object_id,
        receiptSha256: hash(canonicalJson(record)),
      }),
    });
    if (typeof issuer?.confirmed !== "boolean")
      return { verified: false, status: "issuer_confirmation_unavailable" };
    if (!issuer.confirmed)
      return { verified: false, status: "issuer_did_not_confirm" };
  }
  const seal = await checkTenantFileSeal(
    record,
    bytes,
    independentReceipt ? "independently matched holder receipt" : "issuer-confirmed certificate",
  );
  const sealed =
    seal.verdict === VERDICT.VALID_PINNED &&
    seal.pin?.matches === true &&
    seal.coverage?.covers_whole_file === true;
  if (!sealed)
    return {
      verified: false,
      status: seal.reason === "LEGACY_VALIDATION_REVISION" ? "legacy_validation_revision_unconfirmed" : "seal_failed",
      seal: seal.verdict,
      fileSha256,
    };
  const getJson = async (href) => {
    const url = new URL(href);
    if (
      url.origin !== origin ||
      !paths.test(url.pathname) ||
      url.username ||
      url.password
    )
      throw Error("Unrecognised verification address.");
    return { status: 200, json: await get(url) };
  };
  const dual = await checkAgainstDual({
    record,
    fileSha256,
    sealHolds: true,
    getJson,
  });
  if (dual.outcome !== "pass")
    return {
      verified: false,
      status: dual.outcome,
      checks: dual.checks,
      fileSha256,
    };
  if (holderReceipt) {
    const { json: attrs } = await getJson(
      origin + "/public/objects/" + record.object_id + "/attributes?limit=1",
    );
    if (!Array.isArray(attrs?.attributes))
      throw Error("The public attributes could not be checked.");
    if (attrs.attributes.length || attrs.next)
      return { verified: false, status: "unexpected_public_attributes" };
  }
  const versionStatus = await readVersionStatus({
    record,
    independentReceipt,
    receiptSha256: holderReceipt ? hash(canonicalJson(record)) : undefined,
    get: (path, options) => get(new URL(path, site), options),
  });
  return {
    verified: true,
    status: "verified_and_sealed",
    reference: record.business_ref,
    objectId: record.object_id,
    network: record.network ?? "dual-sandbox",
    fileSha256,
    wholeFile: true,
    receiptTrust: independentReceipt ? "independently_supplied_receipt_sha256" : "issuing_installation",
    ...(holderReceipt && Array.isArray(record.browser_view_reports)
      ? { browserViewReports: record.browser_view_reports }
      : {}),
    checks: dual.checks,
    actionIds: record.stages.map((s) => s.action_id),
    versionStatus: { ...versionStatus, ...versionStatusText(versionStatus) },
  };
}
