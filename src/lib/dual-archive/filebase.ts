import { checkAgainstDual } from "../../../public/verify/tenant/record-check.js";
import { TenantError } from "../dual-tenant/protocol.ts";
import { DUAL_SANDBOX_ORIGIN } from "../dual-workspace/protocol.ts";
import { readArchivePublicJson } from "./evidence.ts";
import {
  extractFilebaseAsset,
  type RegisteredFilebaseCar,
} from "./filebase-car.ts";
import { readArchiveResponse } from "./ipfs.ts";
import type { ArchiveCopies, ArchiveReceipt } from "./proof.ts";

// The Filebase Free pin is the CAR file itself. The original Dual IPFS
// directory and its encrypted asset are registered independently inside it.
const phoneQuote = {
  envelopeId: "502f1728-dc3c-4556-87f3-c552defb422b",
  businessRef: "SDT-RTW2TFND11N8",
  organizationId: "6b016ba5de2e8c6516d96350",
  agreementObjectId: "6b036cad45ab78f7c4da1fa0",
  completionActionId: "6b038e7345ab78f7c4da266d",
  archiveObjectId: "6b03aca145ab78f7c4da2c7c",
  archiveMintActionId: "6b03aca145ab78f7c4da2c7d",
  sealedPdfSha256:
    "cf3b7cae01432037feee3b2ef069070e99d697964b6a06d060230354494d6f85",
  car: {
    fileCid: "QmexX72cK1euGgXJbo8Lvmj1TMxw6me1SETAd7kyYhAf8m",
    carBytes: 50_773,
    carSha256:
      "428e1d406f6e211dcce350f2cf4d8b9b9db5fb33e8f16ffbdc3b77f4827393ad",
    originalIpfsPath:
      "/ipfs/bafybeifszgmvcajsk42edhi4kbvl3gec5uc254oi2udduoxxfktw75kmj4/assets/6b03ac8686270c6f6273aa82",
    assetBytes: 50_471,
    assetSha256:
      "6a17a970cf05fab8589ef1b77cc834e5a0c0324946f6cde05fde746fe609e413",
    ciphertextSha256:
      "8968c3bf6206a34e2f0bc196280551ecc08aa19ce0bf5ee88bfb6fecb8f4d17d",
  },
} as const;

type ArchiveOwner = {
  envelope_id: string;
  organization_id: string;
  owner_address: string;
  agreement_record: Record<string, unknown>;
};
type FilebaseReceipt = Pick<
  ArchiveReceipt,
  "objectId" | "actionId" | "snapshot"
>;

/** Only called with the current owner-scoped row and proved Dual receipt. */
export function registeredFilebaseCopy(
  sandbox: string,
  row: ArchiveOwner,
  receipt: FilebaseReceipt,
  copies: Pick<ArchiveCopies, "ipfsPath">,
): RegisteredFilebaseCar | undefined {
  const { snapshot } = receipt;
  const record = row.agreement_record;
  const last = Array.isArray(record.stages) ? record.stages.at(-1) : null;
  if (
    sandbox === DUAL_SANDBOX_ORIGIN &&
    row.envelope_id === phoneQuote.envelopeId &&
    row.organization_id === phoneQuote.organizationId &&
    snapshot.organization_id === row.organization_id &&
    receipt.objectId === phoneQuote.archiveObjectId &&
    (snapshot.revision !== 1 ||
      receipt.actionId === phoneQuote.archiveMintActionId) &&
    snapshot.agreement_object_id === phoneQuote.agreementObjectId &&
    snapshot.completion_action_id === phoneQuote.completionActionId &&
    snapshot.sealed_pdf_sha256 === phoneQuote.sealedPdfSha256 &&
    snapshot.asset_sha256 === phoneQuote.car.assetSha256 &&
    snapshot.ciphertext_sha256 === phoneQuote.car.ciphertextSha256 &&
    copies.ipfsPath === phoneQuote.car.originalIpfsPath &&
    record.dual_origin === sandbox &&
    typeof record.owner === "string" &&
    record.owner.toLowerCase() === row.owner_address.toLowerCase() &&
    record.organization_id === row.organization_id &&
    record.business_ref === phoneQuote.businessRef &&
    record.object_id === snapshot.agreement_object_id &&
    record.final_sha256 === snapshot.sealed_pdf_sha256 &&
    last?.stage === "completed" &&
    last.action_id === snapshot.completion_action_id
  )
    return phoneQuote.car;
}

const invalidCopy = () =>
  new TenantError(
    "not_ready",
    "The file returned by Filebase did not match this encrypted archive.",
    502,
  );
const unavailable = () =>
  new TenantError(
    "not_ready",
    "Filebase could not return its copy. Try again.",
    503,
  );

export async function readFilebaseAsset(
  source: RegisteredFilebaseCar,
  fetcher: typeof fetch = fetch,
): Promise<Buffer> {
  // The caller selects a registered copy. Nothing on the request supplies a
  // network destination, credential or alternate source.
  const url = `https://rough-salmon-lemming.myfilebase.com/ipfs/${source.fileCid}`;
  const signal = AbortSignal.timeout(15_000);
  const response = await fetcher(url, {
    method: "GET",
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal,
  }).catch(() => {
    throw unavailable();
  });
  if (response.status !== 200 || response.redirected || !response.body) {
    await response.body?.cancel();
    throw unavailable();
  }
  const reportedCid = response.headers.get("x-ipfs-roots");
  if (reportedCid !== null && reportedCid !== source.fileCid) {
    await response.body.cancel();
    throw invalidCopy();
  }
  try {
    const car = await readArchiveResponse(response, source.carBytes);
    return extractFilebaseAsset(car, source);
  } catch {
    if (signal.aborted) throw unavailable();
    throw invalidCopy();
  }
}

export async function readAgreementFilebaseCopy(
  sandbox: string,
  row: ArchiveOwner,
  receipt: FilebaseReceipt,
  copies: Pick<ArchiveCopies, "ipfsPath">,
) {
  const source = registeredFilebaseCopy(sandbox, row, receipt, copies);
  if (!source)
    throw new TenantError(
      "not_found",
      "No Filebase copy is registered for this agreement.",
      404,
    );
  // Check the completed agreement directly on Dual. The original PDF and
  // SignuDoc storage can be offline during archive recovery.
  const proof = await checkAgainstDual({
    record: row.agreement_record,
    fileSha256: receipt.snapshot.sealed_pdf_sha256,
    getJson: readArchivePublicJson,
  });
  if (proof.outcome !== "pass")
    throw new TenantError(
      "not_ready",
      "Dual could not confirm the completed agreement for this Filebase copy.",
      409,
    );
  return readFilebaseAsset(source);
}
