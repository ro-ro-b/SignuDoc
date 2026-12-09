import { z } from "zod";
import { archiveCidIsValid } from "../dual-archive/cid.ts";
import { ARCHIVE_ENVELOPE_OVERHEAD } from "../dual-archive/envelope.ts";
import { DOCUMENT_MAX_PDF_BYTES, DOCUMENT_REFERENCE } from "./policy.ts";

export const DOCUMENT_BACKUP_MAX_BYTES =
  DOCUMENT_MAX_PDF_BYTES + ARCHIVE_ENVELOPE_OVERHEAD;
const maxBase64Bytes = 4 * Math.ceil(DOCUMENT_BACKUP_MAX_BYTES / 3);
export const DOCUMENT_BACKUP_MAX_BODY_BYTES = maxBase64Bytes + 1024;

const cid = z.string().refine(archiveCidIsValid);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const ciphertext = z.string().min(1).max(maxBase64Bytes);

export const documentBackupIdentity = z.strictObject({
  cid,
  ciphertextSha256: digest,
  fileSha256: digest,
});

export type DocumentBackupIdentity = z.infer<typeof documentBackupIdentity>;

export const documentBackupKit = documentBackupIdentity.extend({
  schema: z.literal("signudoc-document-recovery-v1"),
  reference: z.string().regex(DOCUMENT_REFERENCE),
  recoveryKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
});

export type DocumentBackupKit = z.infer<typeof documentBackupKit>;

export const documentBackupCopyRole = z.enum(["primary", "replica"]);
export const documentBackupCopyStatus = z.enum([
  "verified",
  "unavailable",
  "unchecked",
]);

const documentBackupHealth = z.strictObject({
  cid,
  verifiedCopies: z.number().int().min(0).max(2),
  copies: z
    .array(
      z.strictObject({
        role: documentBackupCopyRole,
        provider: z.string().min(1),
        status: documentBackupCopyStatus,
        checkedAt: z.iso.datetime().nullable(),
      }),
    )
    .max(2),
  retentionOwner: z.string().min(1),
});

export type DocumentBackupHealth = z.infer<typeof documentBackupHealth>;

export const documentBackupHealthResponse = z.strictObject({
  backup: documentBackupHealth.nullable(),
});

export const documentBackupCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("prepare"),
    ciphertext,
    ciphertextSha256: digest,
    fileSha256: digest,
  }),
  documentBackupIdentity.extend({ action: z.literal("save"), ciphertext }),
  documentBackupIdentity.extend({ action: z.literal("recover") }),
  z.strictObject({ action: z.literal("check"), fileSha256: digest }),
]);

export function sameDocumentBackup(
  a: DocumentBackupIdentity,
  b: DocumentBackupIdentity,
) {
  return (
    a.cid === b.cid &&
    a.ciphertextSha256 === b.ciphertextSha256 &&
    a.fileSha256 === b.fileSha256
  );
}
