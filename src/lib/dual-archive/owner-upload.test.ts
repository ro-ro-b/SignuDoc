import assert from "node:assert/strict";
import { test } from "node:test";
import { authorizeDirectUpload } from "../services/direct-upload.ts";
import { encryptArchivePdf, decryptArchivePdf } from "./crypto.ts";
import {
  archiveDigest,
  encodeArchiveAsset,
  ARCHIVE_MAX_ASSET_BYTES,
} from "./proof.ts";
import {
  archiveUploadPrefix,
  archiveUploadPolicy,
  assertArchiveUploadTarget,
  readOwnerEncryptedUpload,
  encryptedUploadSchema,
} from "./owner-upload.ts";

const envelopeId = "486d2e4e-cff4-407f-a71f-d4749b1eb617";
const prefix = archiveUploadPrefix("workspace-one", envelopeId);
const pdf = Buffer.from("the signed agreement");
const encrypted = encryptArchivePdf(pdf);
const asset = encodeArchiveAsset(encrypted.ciphertext);
function uploadOf(bytes: Buffer) {
  const assetSha256 = archiveDigest(bytes);
  return {
    uploadKey: prefix + assetSha256 + ".json",
    assetSha256,
    sealedPdfSha256: archiveDigest(pdf),
  };
}
const upload = uploadOf(asset);
function privateObject(bytes: Buffer, contentType = "application/json") {
  return {
    async getObjectStream(key: string) {
      return {
        bucketName: "private-store",
        key,
        contentType,
        stream: new Blob([Uint8Array.from(bytes)]).stream(),
      };
    },
  };
}
const original = { sha256: archiveDigest(pdf), length: pdf.byteLength };

test("new ciphertext keeps the original asset and can be opened with the owner-held key", async () => {
  const result = await readOwnerEncryptedUpload(
    privateObject(asset),
    upload,
    prefix,
    original,
  );
  assert.deepEqual(result, {
    asset,
    ciphertextSha256: encrypted.ciphertextSha256,
  });
  assert.deepEqual(
    decryptArchivePdf(encrypted.ciphertext, encrypted.recoveryKey, encrypted),
    pdf,
  );
  assert.equal(
    encryptedUploadSchema.safeParse({
      ...upload,
      recoveryKey: encrypted.recoveryKey,
    }).success,
    false,
  );
});

test("a replay checks the reserved ciphertext and source with no access to the staged object", () => {
  assert.doesNotThrow(() =>
    assertArchiveUploadTarget(
      upload,
      prefix,
      original.sha256,
      upload.assetSha256,
    ),
  );
  assert.throws(() =>
    assertArchiveUploadTarget(upload, prefix, original.sha256, "a".repeat(64)),
  );
  assert.throws(() =>
    assertArchiveUploadTarget(
      upload,
      prefix,
      "b".repeat(64),
      upload.assetSha256,
    ),
  );
  const otherPrefix = archiveUploadPrefix("workspace-two", envelopeId);
  assert.throws(() =>
    assertArchiveUploadTarget(
      upload,
      otherPrefix,
      original.sha256,
      upload.assetSha256,
    ),
  );
  assert.throws(() =>
    assertArchiveUploadTarget(
      { ...upload, uploadKey: upload.uploadKey.replace(envelopeId, "another") },
      prefix,
      original.sha256,
    ),
  );
});

test("altered bytes, hidden fields, invalid content type and disagreed lengths are refused", async () => {
  await assert.rejects(
    readOwnerEncryptedUpload(
      privateObject(Buffer.from("altered")),
      upload,
      prefix,
      original,
    ),
  );
  await assert.rejects(
    readOwnerEncryptedUpload(
      privateObject(asset, "application/pdf"),
      upload,
      prefix,
      original,
    ),
  );
  await assert.rejects(
    readOwnerEncryptedUpload(privateObject(asset), upload, prefix, {
      ...original,
      length: original.length + 1,
    }),
  );
  await assert.rejects(
    readOwnerEncryptedUpload(privateObject(asset), upload, prefix, {
      ...original,
      sha256: "a".repeat(64),
    }),
  );
  const duplicate = Buffer.from(
    asset
      .toString()
      .replace('"ciphertext":', '"ciphertext":"unrelated","ciphertext":'),
  );
  const invalid = encodeArchiveAsset(Buffer.alloc(200));
  for (const bytes of [
    duplicate,
    invalid,
    Buffer.alloc(ARCHIVE_MAX_ASSET_BYTES + 1),
  ]) {
    await assert.rejects(
      readOwnerEncryptedUpload(
        privateObject(bytes),
        uploadOf(bytes),
        prefix,
        original,
      ),
    );
  }
});

test("only the owner's exact JSON asset path receives a short non-overwriting upload URL", async () => {
  const policy = archiveUploadPolicy(prefix);
  for (const bad of [
    upload.uploadKey.replace(envelopeId, "another"),
    upload.uploadKey + ".pdf",
    prefix + "../" + upload.assetSha256 + ".json",
    archiveUploadPrefix("other", envelopeId) + upload.assetSha256 + ".json",
  ]) {
    assert.equal(policy.accepts(bad), false);
  }
  const response = await authorizeDirectUpload({
    body: {
      type: "blob.generate-presigned-url",
      payload: { pathname: upload.uploadKey, multipart: false },
    },
    request: new Request(
      "https://example.invalid/api/archive?upload=encrypted",
      { method: "POST" },
    ),
    policy,
    issueToken: async (options) => {
      assert.deepEqual(options.operations, ["put"]);
      assert.deepEqual(options.allowedContentTypes, ["application/json"]);
      assert.equal(options.pathname, upload.uploadKey);
      assert.equal(options.maximumSizeInBytes, ARCHIVE_MAX_ASSET_BYTES);
      assert.ok(
        options.validUntil > Date.now() &&
          options.validUntil <= Date.now() + 600000,
      );
      return {
        clientSigningToken: "test-only",
        delegationToken:
          Buffer.from(
            JSON.stringify({ ...options, storeId: "store_test" }),
          ).toString("base64url") + ".signature",
        validUntil: options.validUntil,
      };
    },
  });
  assert.ok("presignedUrlPayload" in response);
  assert.deepEqual(response.presignedUrlPayload.params, {
    "vercel-blob-add-random-suffix": "false",
    "vercel-blob-allow-overwrite": "false",
    "vercel-blob-allowed-content-types": "application/json",
    "vercel-blob-maximum-size-in-bytes": String(ARCHIVE_MAX_ASSET_BYTES),
    "vercel-blob-ttl-days": "1",
  });
});
