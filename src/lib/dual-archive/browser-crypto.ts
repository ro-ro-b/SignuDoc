// Browser-only primitives for the v1 envelope and canonical ciphertext asset.
// Node interoperability is tested against crypto.ts and proof.ts.
import type { ArchiveRecoveryKit } from "./proof.ts";
import {
  ARCHIVE_MAGIC as MAGIC,
  ARCHIVE_NONCE_OFFSET as NONCE_OFFSET,
  ARCHIVE_NONCE_BYTES as NONCE_BYTES,
  ARCHIVE_HEADER_BYTES as HEADER_LENGTH,
  ARCHIVE_TAG_BYTES,
  ARCHIVE_ENVELOPE_OVERHEAD as OVERHEAD,
  archiveEnvelopePlaintextLength,
} from "./envelope.ts";

const ASSET_SCHEMA = "signudoc-archive-ciphertext-v1";
const KEY_SCHEMA = "signudoc-workspace-archive-key-v1";
export const MAX_BROWSER_ASSET_BYTES = 10 * 1024 * 1024;
const MAX_PDF_BYTES =
  Math.floor(((MAX_BROWSER_ASSET_BYTES - 256) * 3) / 4) - OVERHEAD;

export type OwnerKey = {
  schema: typeof KEY_SCHEMA;
  agreementId: string;
  reference: string;
  sealedPdfSha256: string;
  assetSha256: string;
  ciphertextSha256: string;
  recoveryKey: string;
  nonce: string;
};
type AgreementIdentity = Pick<OwnerKey, "agreementId" | "reference">;
export type OwnerEncryption = {
  uploadPrefix: string;
  maximumPdfBytes: number;
  sealedPdfSha256: string;
};
type Manifest = Omit<ArchiveRecoveryKit, "recoveryKey">;
type Bytes = Uint8Array<ArrayBuffer>;

export function archiveBase64(bytes: Uint8Array) {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192)
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  return btoa(chunks.join(""));
}

function base64url(bytes: Uint8Array) {
  return archiveBase64(bytes)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function decodeUrl(text: string, length: number) {
  if (
    typeof text !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(text) ||
    text.length !== Math.ceil((length * 4) / 3)
  )
    throw new Error("Choose a valid SignuDoc owner key file.");
  const bytes = Uint8Array.from(
    atob(text.replaceAll("-", "+").replaceAll("_", "/")),
    (char) => char.charCodeAt(0),
  );
  if (bytes.length !== length || base64url(bytes) !== text)
    throw new Error("Choose a valid SignuDoc owner key file.");
  return bytes;
}

export async function browserSha256(bytes: Bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export function archiveKeyIsValid(recoveryKey: string, nonce: string) {
  try {
    decodeUrl(recoveryKey, 32).fill(0);
    decodeUrl(nonce, NONCE_BYTES);
    return true;
  } catch {
    return false;
  }
}

export async function encryptArchiveEnvelope(
  pdf: Bytes,
  saved?: { recoveryKey: string; nonce: string },
) {
  const rawKey = saved
    ? decodeUrl(saved.recoveryKey, 32)
    : crypto.getRandomValues(new Uint8Array(32));
  try {
    const nonce = saved
      ? decodeUrl(saved.nonce, NONCE_BYTES)
      : crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    const header = new Uint8Array(HEADER_LENGTH);
    header.set(MAGIC);
    new DataView(header.buffer).setUint32(MAGIC.length, pdf.length, false);
    header.set(nonce, NONCE_OFFSET);
    const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, [
      "encrypt",
    ]);
    const sealed = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: nonce,
        additionalData: header,
        tagLength: ARCHIVE_TAG_BYTES * 8,
      },
      key,
      pdf,
    );
    const ciphertext = new Uint8Array(HEADER_LENGTH + sealed.byteLength);
    ciphertext.set(header);
    ciphertext.set(new Uint8Array(sealed), HEADER_LENGTH);
    return {
      ciphertext,
      recoveryKey: base64url(rawKey),
      nonce: base64url(nonce),
    };
  } finally {
    rawKey.fill(0);
  }
}

export async function decryptArchiveEnvelope(
  ciphertext: Bytes,
  recoveryKey: string,
  expectedNonce: string,
): Promise<Bytes> {
  const header = ciphertext.subarray(0, HEADER_LENGTH);
  const nonce = header.subarray(NONCE_OFFSET);
  if (
    archiveEnvelopePlaintextLength(ciphertext) === null ||
    base64url(nonce) !== expectedNonce
  ) {
    throw new Error("Invalid encrypted archive envelope.");
  }
  const rawKey = decodeUrl(recoveryKey, 32);
  try {
    const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, [
      "decrypt",
    ]);
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: nonce,
          additionalData: header,
          tagLength: ARCHIVE_TAG_BYTES * 8,
        },
        key,
        ciphertext.subarray(HEADER_LENGTH),
      ),
    );
  } finally {
    rawKey.fill(0);
  }
}

export function pdfByteLimit(options: OwnerEncryption) {
  if (
    !Number.isSafeInteger(options.maximumPdfBytes) ||
    options.maximumPdfBytes < 1
  )
    throw new Error("The archive size limit could not be verified.");
  return Math.min(options.maximumPdfBytes, MAX_PDF_BYTES);
}

export async function readBoundedBytes(
  response: Response,
  limit: number,
): Promise<Bytes> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The download was empty.");
  try {
    const declared = response.headers.get("content-length");
    if (
      !response.ok ||
      (declared !== null &&
        (!/^\d+$/.test(declared) || Number(declared) > limit))
    )
      throw new Error(
        "The archive file could not be downloaded within the size limit.",
      );
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit)
        throw new Error("The archive file exceeds its size limit.");
      chunks.push(value);
    }
    if (!size) throw new Error("The download was empty.");
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function readOwnerKey(
  file: Blob,
  identity: AgreementIdentity,
): Promise<OwnerKey> {
  if (file.size > 4096)
    throw new Error("Choose the small SignuDoc owner key JSON file.");
  let key: OwnerKey;
  try {
    key = JSON.parse(await file.text());
  } catch {
    throw new Error("Choose a valid SignuDoc owner key JSON file.");
  }
  if (
    key?.schema !== KEY_SCHEMA ||
    key.agreementId !== identity.agreementId ||
    key.reference !== identity.reference
  )
    throw new Error(
      "This owner key is for a different agreement or has an unknown format.",
    );
  if (
    ![key.sealedPdfSha256, key.assetSha256, key.ciphertextSha256].every(
      (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash),
    )
  )
    throw new Error("The owner key file has invalid fingerprints.");
  decodeUrl(key.recoveryKey, 32).fill(0);
  decodeUrl(key.nonce, NONCE_BYTES);
  return key;
}

// A saved key can recreate only its original ciphertext. Check the PDF before
// reusing its nonce and check both ciphertext commitments before returning it.
export async function prepareOwnerArchive(
  pdf: Bytes,
  options: OwnerEncryption,
  identity: AgreementIdentity,
  saved?: OwnerKey,
) {
  if (
    !pdf.length ||
    pdf.length > pdfByteLimit(options) ||
    (await browserSha256(pdf)) !== options.sealedPdfSha256
  )
    throw new Error("The downloaded PDF did not match the sealed agreement.");
  if (
    saved &&
    (saved.agreementId !== identity.agreementId ||
      saved.reference !== identity.reference ||
      saved.sealedPdfSha256 !== options.sealedPdfSha256)
  )
    throw new Error("The owner key does not match this sealed agreement.");
  const { ciphertext, recoveryKey, nonce } = await encryptArchiveEnvelope(
    pdf,
    saved,
  );
  const asset = new TextEncoder().encode(
    JSON.stringify({
      schema: ASSET_SCHEMA,
      ciphertext: archiveBase64(ciphertext),
    }),
  );
  const [assetSha256, ciphertextSha256] = await Promise.all([
    browserSha256(asset),
    browserSha256(ciphertext),
  ]);
  if (
    saved &&
    (assetSha256 !== saved.assetSha256 ||
      ciphertextSha256 !== saved.ciphertextSha256)
  )
    throw new Error(
      "The saved owner key could not reproduce the original archive.",
    );
  const ownerKey: OwnerKey = {
    schema: KEY_SCHEMA,
    ...identity,
    sealedPdfSha256: options.sealedPdfSha256,
    assetSha256,
    ciphertextSha256,
    recoveryKey,
    nonce,
  };
  return { asset, ownerKey };
}

/** The caller owns the authenticated plaintext and should clear it after use. */
export async function recoverOwnerPdf(
  manifest: Manifest,
  identity: AgreementIdentity,
  ownerKey: OwnerKey,
  asset: Bytes,
): Promise<Bytes> {
  const snapshot = manifest?.receipt?.snapshot;
  if (
    !snapshot ||
    "recoveryKey" in manifest ||
    identity.agreementId !== ownerKey.agreementId ||
    identity.reference !== ownerKey.reference ||
    snapshot.sealed_pdf_sha256 !== ownerKey.sealedPdfSha256 ||
    snapshot.asset_sha256 !== ownerKey.assetSha256 ||
    snapshot.ciphertext_sha256 !== ownerKey.ciphertextSha256
  )
    throw new Error(
      "The agreement, owner key and encrypted copy must match the archive receipt.",
    );
  return recoverArchivePdf(
    manifest,
    identity.reference,
    asset,
    ownerKey.recoveryKey,
    ownerKey.nonce,
  );
}

/** An authenticated kit for a legacy archive already contains its recovery key. */
export async function recoverLegacyPdf(
  kit: ArchiveRecoveryKit,
  reference: string,
  asset: Bytes,
): Promise<Bytes> {
  return recoverArchivePdf(kit, reference, asset, kit.recoveryKey);
}

async function recoverArchivePdf(
  manifest: Manifest,
  reference: string,
  asset: Bytes,
  recoveryKey: string,
  expectedNonce?: string,
): Promise<Bytes> {
  const snapshot = manifest?.receipt?.snapshot;
  if (
    !snapshot ||
    manifest.schema !== "signudoc-archive-recovery-v1" ||
    manifest.agreementRecord?.business_ref !== reference ||
    manifest.agreementRecord?.object_id !== snapshot.agreement_object_id ||
    !asset.length ||
    asset.length > MAX_BROWSER_ASSET_BYTES ||
    (await browserSha256(asset)) !== snapshot.asset_sha256
  )
    throw new Error(
      "The agreement, owner key and encrypted copy must match the archive receipt.",
    );
  const parsed = JSON.parse(new TextDecoder().decode(asset));
  if (parsed?.schema !== ASSET_SCHEMA || typeof parsed.ciphertext !== "string")
    throw new Error("Invalid encrypted archive asset.");
  const ciphertext = Uint8Array.from(atob(parsed.ciphertext), (char) =>
    char.charCodeAt(0),
  );
  const nonce = base64url(ciphertext.subarray(NONCE_OFFSET, HEADER_LENGTH));
  if (
    archiveEnvelopePlaintextLength(ciphertext) === null ||
    (expectedNonce !== undefined && nonce !== expectedNonce) ||
    (await browserSha256(ciphertext)) !== snapshot.ciphertext_sha256
  )
    throw new Error(
      "The encrypted copy does not match its fingerprint or format.",
    );
  let pdf: Bytes | undefined;
  try {
    pdf = await decryptArchiveEnvelope(ciphertext, recoveryKey, nonce);
    if ((await browserSha256(pdf)) !== snapshot.sealed_pdf_sha256)
      throw new Error();
    return pdf;
  } catch {
    pdf?.fill(0);
    throw new Error("This owner key could not recover the exact sealed PDF.");
  }
}

export async function verifiedOwnerKit(
  manifest: Manifest,
  identity: AgreementIdentity,
  ownerKey: OwnerKey,
  asset: Bytes,
): Promise<ArchiveRecoveryKit> {
  const pdf = await recoverOwnerPdf(manifest, identity, ownerKey, asset);
  pdf.fill(0);
  return { ...manifest, recoveryKey: ownerKey.recoveryKey };
}
