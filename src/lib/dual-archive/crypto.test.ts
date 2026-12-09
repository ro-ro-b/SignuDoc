import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { MAX_UPLOAD_SIZE_BYTES } from "../types/domain.ts";
import {
  decryptArchivePdf,
  encryptArchivePdf,
  MAX_ARCHIVE_CIPHERTEXT_BYTES,
} from "./crypto.ts";

const pdf = Buffer.from("%PDF-1.7\nSynthetic archive document.\n%%EOF");
const hash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

test("archive v1 recovers the exact PDF and uses a new key and nonce for each document", () => {
  const a = encryptArchivePdf(pdf);
  const b = encryptArchivePdf(pdf);
  assert.deepEqual(decryptArchivePdf(a.ciphertext, a.recoveryKey, a), pdf);
  assert.equal(a.sealedPdfSha256, hash(pdf));
  assert.equal(a.ciphertextSha256, hash(a.ciphertext));
  assert.equal(a.ciphertext.length, pdf.length + 40);
  assert.match(a.recoveryKey, /^[a-zA-Z0-9_-]{43}$/);
  assert.notEqual(a.recoveryKey, b.recoveryKey);
  assert.notDeepEqual(
    a.ciphertext.subarray(12, 24),
    b.ciphertext.subarray(12, 24),
  );
  assert.equal(a.ciphertext.includes(pdf), false);
  assert.throws(() => decryptArchivePdf(a.ciphertext, b.recoveryKey, a));
});

test("malformed recovery keys, changed digests and changed envelope bytes fail closed", () => {
  const a = encryptArchivePdf(pdf);
  for (const key of [
    "",
    a.recoveryKey + "=",
    "!".repeat(43),
    "A".repeat(42) + "B",
  ]) {
    assert.throws(() => decryptArchivePdf(a.ciphertext, key, a));
  }
  for (const digest of ["sealedPdfSha256", "ciphertextSha256"]) {
    for (const value of ["", "0".repeat(64), a.sealedPdfSha256.toUpperCase()]) {
      assert.throws(() =>
        decryptArchivePdf(a.ciphertext, a.recoveryKey, {
          ...a,
          [digest]: value,
        }),
      );
    }
  }
  // Recalculate the outer digest so these cases exercise header and GCM checks.
  for (const index of [0, 7, 11, 12, 24, a.ciphertext.length - 1]) {
    const changed = Buffer.from(a.ciphertext);
    changed[index] ^= 1;
    assert.throws(() =>
      decryptArchivePdf(changed, a.recoveryKey, {
        ...a,
        ciphertextSha256: hash(changed),
      }),
    );
  }
  for (const changed of [
    a.ciphertext.subarray(0, 39),
    a.ciphertext.subarray(0, -1),
    Buffer.concat([a.ciphertext, Buffer.from([0])]),
  ]) {
    assert.throws(() =>
      decryptArchivePdf(changed, a.recoveryKey, {
        ...a,
        ciphertextSha256: hash(changed),
      }),
    );
  }
});

test("archive follows the document upload bound and accepts the exact upper and lower limits", () => {
  for (const size of [1, MAX_UPLOAD_SIZE_BYTES]) {
    const bytes = Buffer.alloc(size, 0x55);
    const a = encryptArchivePdf(bytes);
    assert.deepEqual(decryptArchivePdf(a.ciphertext, a.recoveryKey, a), bytes);
  }
  assert.throws(() => encryptArchivePdf(Buffer.alloc(0)));
  assert.throws(() =>
    encryptArchivePdf(Buffer.alloc(MAX_UPLOAD_SIZE_BYTES + 1)),
  );
  const a = encryptArchivePdf(pdf);
  assert.throws(() =>
    decryptArchivePdf(
      Buffer.alloc(MAX_ARCHIVE_CIPHERTEXT_BYTES + 1),
      a.recoveryKey,
      a,
    ),
  );
});
