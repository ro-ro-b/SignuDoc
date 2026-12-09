import { z } from "zod";
import { detectIssuanceFileType } from "../../../public/verify/statement/file-type.mjs";
import {
  decryptArchivePdf,
  encryptArchivePdf,
} from "../dual-archive/crypto.ts";
import {
  ARCHIVE_MAX_PDF_BYTES,
  archiveDigest,
  decodeArchiveAsset,
  encodeArchiveAsset,
} from "../dual-archive/proof.ts";
import {
  ArchiveAssetLookupError,
  ArchiveUploadRefused,
  findDualArchiveAsset,
  opaqueArchiveAssetName,
  readVerifiedDualArchiveAsset,
  uploadDualArchiveAsset,
  verifyDualArchiveAsset,
  type ArchiveProvider,
} from "../dual-archive/storage.ts";
import { proveSender, type SenderPresence } from "../dual-tenant/authority.ts";
import {
  hasTenantWorkTime,
  type TenantContext,
} from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { openJson, sealJson } from "../dual-workspace/crypto.ts";
import {
  DUAL_ID_PATTERN,
  DUAL_SANDBOX_ORIGIN,
  workspaceNetwork,
  workspaceNetworkOrigin,
} from "../dual-workspace/protocol.ts";
import { looksLikePdf } from "../pdf-import-rules.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  archiveKey,
  bindAssetId,
  claimUpload,
  clearVerifiedStage,
  confirmCopy,
  markUploadRefused,
  readArchive,
  readSealedKey,
  reserveArchive,
  type CopyRow,
} from "./journal.ts";

export { ARCHIVE_MAX_PDF_BYTES as MAX_RETAINED_PDF_BYTES };
const providers = ["gcs", "ipfs"] as const;
const keyPurpose = "retained-pdf-archive/key/v1";
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const identitySchema = z.object({
  product: z.enum(["issued-pdf", "agents-pdf"]),
  resourceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/),
  workspaceId: z.string().min(1).max(256),
  organizationId: z.string().regex(DUAL_ID_PATTERN),
  sha256: digestSchema,
});
const recordSchema = identitySchema.extend({
  byteLength: z.number().int().positive(),
});

export type RetainedPdfRecordIdentity = z.infer<typeof identitySchema>;
export type RetainedPdfRecord = z.infer<typeof recordSchema>;
export type RetainedPdfReconciliation =
  "no_match" | "lookup_unavailable" | "lookup_invalid" | "candidate_unverified";
export type RetainedPdfCopy =
  | { state: "waiting" | "refused" }
  | {
      state: "pending";
      uploadAcknowledged: boolean;
      reconciliation?: RetainedPdfReconciliation;
    }
  | {
      state: "verified";
      assetId: string;
      verifiedAt: string;
      ipfsPath?: string;
    };
export type RetainedPdfArchiveView = {
  network: "sandbox";
  state: "available" | "pending" | "verified";
  sha256: string;
  byteLength: number;
  copies: Record<ArchiveProvider, RetainedPdfCopy>;
};
type SavedArchive = NonNullable<Awaited<ReturnType<typeof readArchive>>>;

function validateAccess(
  context: TenantContext,
  presence: SenderPresence,
  record: RetainedPdfRecordIdentity,
) {
  for (const bases of [
    context.workspace.transport.bases,
    context.transport.bases,
  ]) {
    if (
      workspaceNetwork(bases) !== "sandbox" ||
      workspaceNetworkOrigin(bases) !== DUAL_SANDBOX_ORIGIN
    ) {
      throw new TenantError(
        "not_found",
        "PDF retention is available in Dual Sandbox.",
        404,
      );
    }
  }
  if (
    record.workspaceId !== presence.workspace.id ||
    record.organizationId !== presence.workspace.organizationId ||
    presence.session.row.workspaceId !== record.workspaceId ||
    presence.session.row.accessOrgId !== record.organizationId ||
    presence.session.row.role !== "owner" ||
    presence.session.row.stage !== "active" ||
    presence.session.row.walletId !== presence.workspace.walletId
  ) {
    throw new TenantError("not_found", "The PDF record was not found.", 404);
  }
}

function validatedRecord(
  context: TenantContext,
  presence: SenderPresence,
  source: RetainedPdfRecord,
) {
  const parsed = recordSchema.safeParse(source);
  if (!parsed.success)
    throw new TenantError("invalid_request", "The PDF record is invalid.", 400);
  validateAccess(context, presence, parsed.data);
  return parsed.data;
}

async function requireOwner(context: TenantContext, presence: SenderPresence) {
  if ((await proveSender(context, presence)).roleName !== "owner") {
    throw new TenantError("forbidden", "A workspace owner is required.", 403);
  }
}

function matchesOriginal(bytes: Uint8Array, record: RetainedPdfRecord) {
  const supportedFile =
    record.product === "issued-pdf"
      ? detectIssuanceFileType(bytes) !== null
      : looksLikePdf(bytes);
  return (
    bytes.byteLength === record.byteLength &&
    supportedFile &&
    archiveDigest(bytes) === record.sha256
  );
}

async function load(
  context: TenantContext,
  record: RetainedPdfRecordIdentity & { byteLength?: number },
) {
  const row = await readArchive(context.database, record);
  if (
    row &&
    (row.organization_id !== record.organizationId ||
      row.pdf_sha256 !== record.sha256 ||
      (record.byteLength !== undefined &&
        row.byte_length !== record.byteLength))
  ) {
    throw new TenantError(
      "mismatch",
      "The PDF record differs from the existing archive.",
    );
  }
  return row;
}

function copyView(
  row?: CopyRow,
  reconciliation?: RetainedPdfReconciliation,
): RetainedPdfCopy {
  if (!row) return { state: "waiting" };
  if (row.state === "pending")
    return {
      state: "pending",
      uploadAcknowledged: row.asset_id !== null,
      ...(reconciliation && { reconciliation }),
    };
  if (row.state !== "verified") return { state: row.state };
  if (!row.verified_at || !row.asset_id)
    throw new TenantError("not_ready", "Archive evidence is incomplete.");
  return {
    state: "verified",
    assetId: row.asset_id,
    verifiedAt: row.verified_at,
    ...(row.ipfs_path ? { ipfsPath: row.ipfs_path } : {}),
  };
}

function view(
  record: RetainedPdfRecord,
  row: SavedArchive | null,
  checks?: Partial<Record<ArchiveProvider, RetainedPdfReconciliation>>,
): RetainedPdfArchiveView {
  const gcs = copyView(row?.gcs, checks?.gcs);
  const ipfs = copyView(row?.ipfs, checks?.ipfs);
  return {
    network: "sandbox",
    state: !row
      ? "available"
      : gcs.state === "verified" && ipfs.state === "verified"
        ? "verified"
        : "pending",
    sha256: record.sha256,
    byteLength: record.byteLength,
    copies: { gcs, ipfs },
  };
}

function sealedKeyBinding(
  record: RetainedPdfRecord,
  ciphertextSha256: string,
  assetSha256: string,
) {
  return archiveDigest(
    canonicalJson([
      ...archiveKey(record),
      record.organizationId,
      record.sha256,
      record.byteLength,
      ciphertextSha256,
      assetSha256,
    ]),
  );
}

function copyReference(row: SavedArchive, provider: ArchiveProvider) {
  return {
    provider,
    name:
      row[provider].opaque_name ??
      `sd-retained-${row.asset_sha256}-${provider}.json`,
    sha256: row.asset_sha256,
  };
}

/** Reads the owner's exact retained-PDF journal without speaking for provider health now. */
export async function readRetainedPdfArchive(
  context: TenantContext,
  presence: SenderPresence,
  source: RetainedPdfRecord,
): Promise<RetainedPdfArchiveView> {
  const record = validatedRecord(context, presence, source);
  return view(record, await load(context, record));
}

/** Reads the stored length for a fingerprint-only record, even without the original. */
export async function readRetainedPdfArchiveByteLength(
  context: TenantContext,
  presence: SenderPresence,
  source: RetainedPdfRecordIdentity,
): Promise<number | null> {
  const parsed = identitySchema.safeParse(source);
  if (!parsed.success)
    throw new TenantError("invalid_request", "The PDF record is invalid.", 400);
  validateAccess(context, presence, parsed.data);
  return (await load(context, parsed.data))?.byte_length ?? null;
}

async function checkCopy(
  context: TenantContext,
  presence: SenderPresence,
  record: RetainedPdfRecord,
  row: SavedArchive,
  provider: ArchiveProvider,
): Promise<RetainedPdfReconciliation | undefined> {
  const copy = row[provider];
  if (copy.state === "verified" || !hasTenantWorkTime(context)) return;
  let reference = copyReference(row, provider);
  const db = context.database;
  let id = copy.asset_id;
  let fromList = false;
  if (!id && copy.state !== "waiting") {
    try {
      id =
        (
          await findDualArchiveAsset(context, presence, reference, {
            allowUnknownVisibility: provider === "ipfs",
            scanSandboxFolder: true,
          })
        )?.id ?? null;
      fromList = id !== null;
    } catch (error) {
      return error instanceof ArchiveAssetLookupError &&
        error.kind === "invalid"
        ? "lookup_invalid"
        : "lookup_unavailable";
    }
    if (!id && copy.state === "pending") return "no_match";
  }
  if (!id) {
    if (!hasTenantWorkTime(context)) return;
    const claimed = await claimUpload(
      db,
      record,
      provider,
      opaqueArchiveAssetName(row.asset_sha256, provider),
    );
    if (!claimed) return; // A concurrent invocation can hold the same claim.
    const { staging_asset: asset, opaque_name: name } = claimed;
    reference = { ...reference, name };
    if (archiveDigest(asset) !== row.asset_sha256)
      throw new TenantError(
        "mismatch",
        "The staged archive could not be verified.",
      );
    try {
      id = (
        await uploadDualArchiveAsset(
          context,
          presence,
          { ...reference, bytes: asset },
          { extendedSandboxIpfsWait: true },
        )
      ).id;
    } catch (error) {
      if (error instanceof ArchiveUploadRefused)
        await markUploadRefused(db, record, provider);
      return;
    }
  }
  if (!fromList) await bindAssetId(db, record, provider, id);
  let evidence: Awaited<ReturnType<typeof verifyDualArchiveAsset>>;
  try {
    evidence = await verifyDualArchiveAsset(context, presence, {
      ...reference,
      id,
    });
  } catch {
    return fromList ? "candidate_unverified" : undefined;
  }
  // A list summary only supplies a candidate. Bind it after the same
  // organization verifies its exact metadata, location and ciphertext digest.
  if (fromList) await bindAssetId(db, record, provider, id);
  await confirmCopy(db, record, provider, evidence);
}

/** The server adapter supplies the proved product record and, on first use, its exact PDF. */
export async function archiveRetainedPdf(
  context: TenantContext,
  presence: SenderPresence,
  source: RetainedPdfRecord,
  bytes?: Uint8Array,
): Promise<RetainedPdfArchiveView> {
  const record = validatedRecord(context, presence, source);
  const fileLabel = record.product === "issued-pdf" ? "file" : "PDF";
  if (record.byteLength > ARCHIVE_MAX_PDF_BYTES)
    throw new TenantError(
      "invalid_request",
      `This ${fileLabel} is too large for Dual Storage.`,
      413,
    );
  if (bytes && !matchesOriginal(bytes, record))
    throw new TenantError(
      "mismatch",
      `The ${fileLabel} does not match the original record.`,
      422,
    );
  await requireOwner(context, presence);
  let row = await load(context, record);
  if (!row) {
    if (!bytes)
      throw new TenantError(
        "not_ready",
        `Select the original ${fileLabel} to create its archive.`,
      );
    const encrypted = encryptArchivePdf(bytes);
    const asset = encodeArchiveAsset(encrypted.ciphertext);
    const assetSha256 = archiveDigest(asset);
    await reserveArchive(context.database, record, {
      ciphertextSha256: encrypted.ciphertextSha256,
      assetSha256,
      asset,
      keySealed: sealJson(
        context.key.key,
        encrypted.recoveryKey,
        sealedKeyBinding(record, encrypted.ciphertextSha256, assetSha256),
        keyPurpose,
      ),
    });
    row = await load(context, record);
    if (!row)
      throw new TenantError(
        "not_ready",
        "The encrypted archive could not be reserved.",
      );
  }

  const checks: Partial<Record<ArchiveProvider, RetainedPdfReconciliation>> =
    {};
  const attempts = await Promise.allSettled(
    providers.map(async (provider) => {
      const check = await checkCopy(context, presence, record, row, provider);
      if (check) checks[provider] = check;
    }),
  );
  for (const attempt of attempts) {
    if (attempt.status === "rejected") throw attempt.reason;
  }
  const result = view(record, await load(context, record), checks);
  if (result.state === "verified")
    await clearVerifiedStage(context.database, record);
  return result;
}

/** Recovers from the selected, previously verified provider alone. */
export async function recoverRetainedPdf(
  context: TenantContext,
  presence: SenderPresence,
  source: RetainedPdfRecord,
  provider: ArchiveProvider,
): Promise<Buffer> {
  const record = validatedRecord(context, presence, source);
  if (!providers.includes(provider))
    throw new TenantError(
      "invalid_request",
      "Select an archive provider.",
      400,
    );
  await requireOwner(context, presence);
  const row = await load(context, record);
  const copy = row?.[provider];
  if (!row || copy?.state !== "verified" || !copy.asset_id)
    throw new TenantError(
      "not_ready",
      "The selected archive copy has not been verified.",
    );
  const sealed = await readSealedKey(context.database, record);
  const recoveryKey =
    sealed &&
    openJson(
      context.key.key,
      sealed.key_sealed,
      sealedKeyBinding(record, row.ciphertext_sha256, row.asset_sha256),
      keyPurpose,
    );
  if (typeof recoveryKey !== "string")
    throw new TenantError("not_ready", "The recovery key could not be opened.");
  try {
    const asset = await readVerifiedDualArchiveAsset(context, presence, {
      ...copyReference(row, provider),
      id: copy.asset_id,
    });
    if (copy.ipfs_path !== asset.ipfsPath)
      throw new Error("Archive path mismatch");
    const ciphertext = decodeArchiveAsset(asset.bytes, row.asset_sha256);
    const pdf = decryptArchivePdf(ciphertext, recoveryKey, {
      ciphertextSha256: row.ciphertext_sha256,
      sealedPdfSha256: record.sha256,
    });
    if (!matchesOriginal(pdf, record)) throw new Error("Original binding mismatch");
    return pdf;
  } catch {
    throw new TenantError(
      "dual_unavailable",
      "The selected archive copy could not be recovered and verified.",
      503,
    );
  }
}
