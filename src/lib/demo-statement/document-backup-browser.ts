import { detectIssuanceFileType } from "../../../public/verify/statement/file-type.mjs";
import {
  archiveKeyIsValid,
  browserSha256,
  decryptArchiveEnvelope,
  encryptArchiveEnvelope,
} from "../dual-archive/browser-crypto.ts";
import {
  DOCUMENT_BACKUP_MAX_BYTES,
  documentBackupKit,
  type DocumentBackupKit,
} from "./document-backup-contract.ts";
import { DOCUMENT_MAX_PDF_BYTES } from "./policy.ts";

export async function readDocumentRecoveryKit(
  file: Blob,
  reference: string,
  fileSha256: string,
) {
  let data: unknown;
  try {
    if (!file.size || file.size > 4096) throw new Error();
    data = JSON.parse(await file.text());
  } catch {
    throw new Error("Choose a SignuDoc recovery kit JSON file.");
  }
  const parsed = documentBackupKit.safeParse(data);
  if (
    !parsed.success ||
    !archiveKeyIsValid(parsed.data.recoveryKey, parsed.data.nonce)
  ) {
    throw new Error("This recovery kit is invalid.");
  }
  if (
    parsed.data.reference !== reference ||
    parsed.data.fileSha256 !== fileSha256
  ) {
    throw new Error(
      "This recovery kit belongs to a different issued document.",
    );
  }
  return parsed.data;
}

export async function encryptIssuedDocument(
  file: Blob,
  expectedSha256: string,
  saved?: DocumentBackupKit,
) {
  if (!file.size || file.size > DOCUMENT_MAX_PDF_BYTES) {
    throw new Error("Choose the original file, up to 2 MiB.");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    const fileSha256 = await browserSha256(bytes);
    if (
      fileSha256 !== expectedSha256 ||
      (saved && saved.fileSha256 !== fileSha256)
    ) {
      throw new Error(
        "This file does not match the issued document’s fingerprint.",
      );
    }
    const encrypted = await encryptArchiveEnvelope(bytes, saved);
    const ciphertextSha256 = await browserSha256(encrypted.ciphertext);
    if (saved && saved.ciphertextSha256 !== ciphertextSha256) {
      throw new Error(
        "This recovery kit could not reproduce the encrypted backup.",
      );
    }
    return { ...encrypted, ciphertextSha256, fileSha256 };
  } finally {
    bytes.fill(0);
  }
}

export async function recoverIssuedDocument(
  ciphertext: Uint8Array<ArrayBuffer>,
  kit: DocumentBackupKit,
  receiptFileSha256: string,
) {
  if (
    kit.fileSha256 !== receiptFileSha256 ||
    ciphertext.byteLength > DOCUMENT_BACKUP_MAX_BYTES ||
    (await browserSha256(ciphertext)) !== kit.ciphertextSha256
  )
    throw new Error(
      "The encrypted copy does not match this recovery kit and issued receipt.",
    );
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  try {
    bytes = await decryptArchiveEnvelope(
      ciphertext,
      kit.recoveryKey,
      kit.nonce,
    );
    if ((await browserSha256(bytes)) !== receiptFileSha256) throw new Error();
    const type = detectIssuanceFileType(bytes) ?? "application/octet-stream";
    return new Blob([bytes], { type });
  } catch {
    throw new Error(
      "This recovery kit could not recover the exact issued file.",
    );
  } finally {
    bytes?.fill(0);
  }
}
