import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { DownloadAccessError } from "../downloads.ts";
import { StorageObjectNotFoundError } from "../services/storage.ts";
import {
  issueRecipientDownloadLink,
  recipientDownloadCapability,
} from "../services/downloads.ts";
import {
  createVerificationBundleResponse,
  MAX_VERIFICATION_BUNDLE_PDF_BYTES,
  MAX_VERIFICATION_BUNDLE_RECEIPT_BYTES,
} from "./verification-bundle.ts";

const pdf = Buffer.from("%PDF-1.7\n\x80\x00\xff\n%%EOF\n", "latin1");
const signedPdfSha256 = createHash("sha256").update(pdf).digest("hex");
const holderReceipt = `{\n  "final_sha256": "${signedPdfSha256}", "title": "Café"\n}\n`;
const download = {
  fileName: "Signed agreement - verification bundle.signudoc",
  fileType: "verification-bundle" as const,
  key: "example/signed.pdf",
  holderReceipt,
  signedPdfSha256,
};

function storage(body: Uint8Array, contentLength = body.byteLength) {
  return {
    async getObjectStream(key: string) {
      assert.equal(key, download.key);
      return {
        bucketName: "example",
        key,
        contentLength,
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body.subarray(0, 9));
            controller.enqueue(body.subarray(9));
            controller.close();
          },
        }),
      };
    },
  };
}

test("bundle preserves the receipt's UTF-8 bytes and every byte of the sealed PDF", async () => {
  const response = await createVerificationBundleResponse(
    download,
    storage(pdf),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(
    response.headers.get("content-type"),
    "application/octet-stream",
  );
  assert.match(
    response.headers.get("content-disposition") ?? "",
    /attachment; filename="[^"]+\.signudoc"/,
  );
  const bundle = Buffer.from(await response.arrayBuffer());
  assert.equal(
    response.headers.get("content-length"),
    String(bundle.byteLength),
  );
  assert.equal(bundle.subarray(0, 8).toString("ascii"), "SDOCVB01");
  const receiptLength = bundle.readUInt32BE(8);
  assert.equal(receiptLength, Buffer.byteLength(holderReceipt, "utf8"));
  assert.deepEqual(
    bundle.subarray(12, 12 + receiptLength),
    Buffer.from(holderReceipt),
  );
  assert.deepEqual(bundle.subarray(12 + receiptLength), pdf);
});

test("bundle refuses an absent, oversized, truncated, or changed sealed PDF", async () => {
  const missingStorage = {
    async getObjectStream(key: string) {
      throw new StorageObjectNotFoundError(key);
    },
  };
  for (const store of [
    missingStorage,
    storage(Buffer.alloc(0)),
    storage(pdf, MAX_VERIFICATION_BUNDLE_PDF_BYTES + 1),
    storage(pdf, pdf.byteLength + 1),
    storage(pdf, pdf.byteLength - 1),
    storage(Buffer.alloc(pdf.byteLength, 0x20)),
  ]) {
    await assert.rejects(createVerificationBundleResponse(download, store), {
      name: DownloadAccessError.name,
      statusCode: 404,
    });
  }
});

test("bundle refuses an empty, oversized, or unbound holder receipt before fetching the PDF", async () => {
  const unexpectedStorage = {
    async getObjectStream() {
      assert.fail(
        "Should not read the PDF when the holder receipt is unavailable",
      );
    },
  };
  for (const receipt of [
    "",
    "a".repeat(MAX_VERIFICATION_BUNDLE_RECEIPT_BYTES + 1),
    JSON.stringify({ final_sha256: "0".repeat(64) }),
  ]) {
    await assert.rejects(
      createVerificationBundleResponse(
        { ...download, holderReceipt: receipt },
        unexpectedStorage,
      ),
      { name: DownloadAccessError.name, statusCode: 404 },
    );
  }
});

test("bundle capabilities work with the same stored hash without upgrading PDF links", async () => {
  const options = { env: { APP_URL: "https://sign.example.test" } };
  const legacy = await issueRecipientDownloadLink(
    { fileType: "signed" },
    options,
  );
  const evidence = await issueRecipientDownloadLink(
    { fileType: "evidence", includeVerificationBundle: true },
    options,
  );
  const signed = await issueRecipientDownloadLink(
    { fileType: "signed", includeVerificationBundle: true },
    options,
  );
  assert.equal(legacy.verificationBundleUrl, undefined);
  assert.equal(evidence.verificationBundleUrl, undefined);
  const bundleToken = new URL(signed.verificationBundleUrl!).pathname
    .split("/")
    .at(-1)!;
  assert.match(bundleToken, /^bundle-v1\.[\w-]{43}$/);
  assert.deepEqual(recipientDownloadCapability(bundleToken), {
    tokenHash: signed.tokenHash,
    verificationBundle: true,
  });
  for (const link of [signed, legacy, evidence]) {
    assert.deepEqual(recipientDownloadCapability(link.token), {
      tokenHash: link.tokenHash,
      verificationBundle: false,
    });
    assert.notEqual(
      recipientDownloadCapability(`bundle-v1.${link.token}`).tokenHash,
      link.tokenHash,
    );
  }
});
