import { z } from "zod";
import { HEX64_PATTERN, TenantError } from "../dual-tenant/protocol.ts";
import type { StorageService } from "../services/storage/types.ts";
import { assertArchiveEnvelope } from "./crypto.ts";
import { readArchiveResponse } from "./ipfs.ts";
import {
  ARCHIVE_MAX_ASSET_BYTES,
  archiveDigest,
  decodeArchiveAsset,
  encodeArchiveAsset,
} from "./proof.ts";

export const encryptedUploadSchema = z.strictObject({
  uploadKey: z.string().max(512),
  assetSha256: z.string().regex(HEX64_PATTERN),
  sealedPdfSha256: z.string().regex(HEX64_PATTERN),
});
export type EncryptedUpload = z.infer<typeof encryptedUploadSchema>;

export function archiveUploadPrefix(workspaceId: string, envelopeId: string) {
  return `archive-staging/${archiveDigest(workspaceId)}/${envelopeId}/`;
}

export function archiveUploadPolicy(prefix: string) {
  return {
    accepts: (key: string) =>
      key.startsWith(prefix) &&
      /^[0-9a-f]{64}\.json$/.test(key.slice(prefix.length)),
    contentType: "application/json",
    maximumBytes: ARCHIVE_MAX_ASSET_BYTES,
  };
}

export function assertArchiveUploadTarget(
  upload: EncryptedUpload,
  prefix: string,
  sealedPdfSha256: string,
  existingAssetSha256?: string,
) {
  if (
    upload.uploadKey !== `${prefix}${upload.assetSha256}.json` ||
    upload.sealedPdfSha256 !== sealedPdfSha256 ||
    (existingAssetSha256 !== undefined &&
      upload.assetSha256 !== existingAssetSha256)
  )
    throw new TenantError(
      "invalid_request",
      "The encrypted upload does not match this agreement and archive.",
      400,
    );
}

export async function readOwnerEncryptedUpload(
  storage: Pick<StorageService, "getObjectStream">,
  upload: EncryptedUpload,
  prefix: string,
  pdf: { sha256: string; length: number },
) {
  assertArchiveUploadTarget(upload, prefix, pdf.sha256);
  try {
    const obj = await storage.getObjectStream(upload.uploadKey);
    if (
      obj.key !== upload.uploadKey ||
      obj.contentType !== "application/json" ||
      (obj.contentLength ?? 0) > ARCHIVE_MAX_ASSET_BYTES
    ) {
      await obj.stream.cancel();
      throw new Error();
    }
    const asset = await readArchiveResponse(
      new Response(obj.stream),
      ARCHIVE_MAX_ASSET_BYTES,
    );
    const ciphertext = decodeArchiveAsset(asset, upload.assetSha256);
    // The owner verifies the GCM tag and plaintext in their browser. Here the
    // server can check the public envelope structure, byte length and digests.
    if (
      assertArchiveEnvelope(ciphertext) !== pdf.length ||
      !asset.equals(encodeArchiveAsset(ciphertext))
    )
      throw new Error();
    return { asset, ciphertextSha256: archiveDigest(ciphertext) };
  } catch {
    throw new TenantError(
      "invalid_request",
      "The staged encrypted copy could not be verified.",
      400,
    );
  }
}
