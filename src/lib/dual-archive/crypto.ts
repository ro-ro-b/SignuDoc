import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { MAX_UPLOAD_SIZE_BYTES } from "../types/domain.ts";
import {
  ARCHIVE_MAGIC as MAGIC,
  ARCHIVE_NONCE_OFFSET as NONCE_OFFSET,
  ARCHIVE_NONCE_BYTES,
  ARCHIVE_HEADER_BYTES as HEADER_BYTES,
  ARCHIVE_TAG_BYTES as TAG_BYTES,
  ARCHIVE_ENVELOPE_OVERHEAD as OVERHEAD,
  archiveEnvelopePlaintextLength,
} from "./envelope.ts";

export const MAX_ARCHIVE_CIPHERTEXT_BYTES = MAX_UPLOAD_SIZE_BYTES + OVERHEAD;

function digest(data: Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

export function assertArchiveEnvelope(bytes: Uint8Array) {
  if (
    bytes.byteLength <= OVERHEAD ||
    bytes.byteLength > MAX_ARCHIVE_CIPHERTEXT_BYTES
  ) {
    throw new Error("Invalid archive envelope size.");
  }
  const length = archiveEnvelopePlaintextLength(bytes);
  if (length === null) {
    throw new Error("Invalid archive envelope header.");
  }
  return length;
}

export function encryptArchivePdf(pdf: Uint8Array) {
  if (!pdf.byteLength || pdf.byteLength > MAX_UPLOAD_SIZE_BYTES) {
    throw new Error("Sealed PDF exceeds archive size limits or is empty.");
  }
  const key = randomBytes(32);
  try {
    const header = Buffer.alloc(HEADER_BYTES);
    header.set(MAGIC);
    header.writeUInt32BE(pdf.byteLength, MAGIC.length);
    const nonce = randomBytes(ARCHIVE_NONCE_BYTES);
    nonce.copy(header, NONCE_OFFSET);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, {
      authTagLength: TAG_BYTES,
    });
    cipher.setAAD(header);
    const ciphertext = Buffer.concat([
      header,
      cipher.update(pdf),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return {
      ciphertext,
      recoveryKey: key.toString("base64url"),
      sealedPdfSha256: digest(pdf),
      ciphertextSha256: digest(ciphertext),
    };
  } finally {
    key.fill(0);
  }
}

export function decryptArchivePdf(
  ciphertext: Uint8Array,
  recoveryKey: string,
  expected: { sealedPdfSha256: string; ciphertextSha256: string },
): Buffer {
  assertArchiveEnvelope(ciphertext);
  if (
    !/^[0-9a-f]{64}$/.test(expected.sealedPdfSha256) ||
    digest(ciphertext) !== expected.ciphertextSha256
  ) {
    throw new Error("Archive digest verification failed.");
  }
  if (typeof recoveryKey !== "string" || recoveryKey.length !== 43) {
    throw new Error("Invalid archive recovery key.");
  }
  const key = Buffer.from(recoveryKey, "base64url");
  try {
    if (key.length !== 32 || key.toString("base64url") !== recoveryKey) {
      throw new Error("Invalid archive recovery key.");
    }
    const header = ciphertext.subarray(0, HEADER_BYTES);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      header.subarray(NONCE_OFFSET),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAAD(header);
    decipher.setAuthTag(ciphertext.subarray(-TAG_BYTES));
    const pdf = Buffer.concat([
      decipher.update(ciphertext.subarray(HEADER_BYTES, -TAG_BYTES)),
      decipher.final(),
    ]);
    if (digest(pdf) !== expected.sealedPdfSha256) {
      throw new Error("Sealed PDF digest verification failed.");
    }
    return pdf;
  } finally {
    key.fill(0);
  }
}
