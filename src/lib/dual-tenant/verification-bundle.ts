import { createHash } from "node:crypto";
import { DownloadAccessError } from "../downloads.ts";
import {
  buildContentDisposition,
  StorageObjectNotFoundError,
  type StorageService,
} from "../services/storage.ts";

const MAGIC = "SDOCVB01";
const PDF_CHUNK_SIZE = 64 * 1024;
export const MAX_VERIFICATION_BUNDLE_RECEIPT_BYTES = 1024 * 1024;
export const MAX_VERIFICATION_BUNDLE_PDF_BYTES = 64 * 1024 * 1024;

export type VerificationBundleDownload = {
  fileType: "verification-bundle";
  fileName: string;
  key: string;
  holderReceipt: string;
  signedPdfSha256: string;
};

function unavailable() {
  return new DownloadAccessError(
    "The sealed PDF is no longer available for this verification bundle.",
    404,
  );
}

async function readVerifiedPdf(
  download: VerificationBundleDownload,
  storage: Pick<StorageService, "getObjectStream">,
): Promise<Uint8Array> {
  const object = await storage.getObjectStream(download.key).catch((error) => {
    if (error instanceof StorageObjectNotFoundError) throw unavailable();
    throw error;
  });
  const length = object.contentLength;
  if (
    !length ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > MAX_VERIFICATION_BUNDLE_PDF_BYTES
  ) {
    await object.stream.cancel().catch(() => undefined);
    throw unavailable();
  }

  // Verify the bounded, stored bytes before committing the response so a
  // missing, mismatched or replaced PDF can never be delivered with a receipt.
  const pdf = new Uint8Array(length);
  const reader = object.stream.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > pdf.byteLength - offset) throw unavailable();
      pdf.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  if (
    offset !== pdf.byteLength ||
    createHash("sha256").update(pdf).digest("hex") !== download.signedPdfSha256
  )
    throw unavailable();

  return pdf;
}

function* bundleChunks(prefix: Uint8Array, pdf: Uint8Array) {
  yield prefix;
  for (let offset = 0; offset < pdf.byteLength; offset += PDF_CHUNK_SIZE) {
    yield pdf.subarray(offset, offset + PDF_CHUNK_SIZE);
  }
}

export async function createVerificationBundleResponse(
  download: VerificationBundleDownload,
  storage: Pick<StorageService, "getObjectStream">,
): Promise<Response> {
  const receipt = Buffer.from(download.holderReceipt, "utf8");
  if (
    !receipt.byteLength ||
    receipt.byteLength > MAX_VERIFICATION_BUNDLE_RECEIPT_BYTES ||
    JSON.parse(download.holderReceipt).final_sha256 !== download.signedPdfSha256
  ) {
    throw new DownloadAccessError(
      "The holder receipt is not available for this verification bundle.",
      404,
    );
  }
  const pdf = await readVerifiedPdf(download, storage);
  const prefix = Buffer.alloc(MAGIC.length + 4 + receipt.byteLength);
  prefix.write(MAGIC, "ascii");
  prefix.writeUInt32BE(receipt.byteLength, MAGIC.length);
  prefix.set(receipt, MAGIC.length + 4);

  const chunks = bundleChunks(prefix, pdf);
  return new Response(
    new ReadableStream({
      pull(controller) {
        const { done, value } = chunks.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel() {
        chunks.return(undefined);
      },
    }),
    {
      headers: {
        "cache-control": "private, no-store",
        "content-disposition": buildContentDisposition(download.fileName),
        "content-length": String(prefix.byteLength + pdf.byteLength),
        "content-type": "application/octet-stream",
        "x-content-type-options": "nosniff",
      },
    },
  );
}
