import { workspaceNetwork } from "@/lib/dual-workspace/protocol";
import { z } from "zod";
import {
  agreementArchiveEncryptedCopy,
  agreementArchiveRecoveryExport,
  changeAgreementArchive,
  readAgreementArchive,
  reviewAgreementArchiveFees,
  authorizeArchiveUpload,
} from "@/lib/dual-archive/service";
import { captureArchiveRecordEvidence } from "@/lib/dual-archive/evidence";
import { ARCHIVE_MAX_REVISION, archiveDigest } from "@/lib/dual-archive/proof";
import { MAX_ARCHIVE_STORAGE_OPERATORS } from "@/lib/dual-archive/storage-terms";
import {
  encryptedUploadSchema,
  archiveUploadPolicy,
} from "@/lib/dual-archive/owner-upload";
import {
  authorizeDirectUpload,
  DirectUploadRequestError,
} from "@/lib/services/direct-upload";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";

export const maxDuration = 120;
type RouteContext = { params: Promise<{ id: string }> };
const category = "dual_agreement_archive";
const commandSchema = z.strictObject({
  action: z.enum(["archive", "renew", "check", "review_fees"]),
  requestedAction: z.enum(["archive", "renew"]).optional(),
  retainedUntil: z.number().int().positive().optional(),
  mainnetReviewSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  revision: z.number().int().min(0).max(ARCHIVE_MAX_REVISION),
  confirm: z.literal(true).optional(),
  encryptedUpload: encryptedUploadSchema.optional(),
  storageConfirmations: z
    .array(z.unknown())
    .max(MAX_ARCHIVE_STORAGE_OPERATORS)
    .optional(),
});

function agreementId(id: string) {
  if (!z.uuid().safeParse(id).success)
    throw new TenantError("not_found", "Agreement not found.", 404);
  return id;
}

export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params;
  return tenantOwnerRead(request, {
    category,
    run: async ({ context, presence }) => {
      const input = { context, presence, envelopeId: agreementId(id) };
      const file = new URL(request.url).searchParams.get("file");
      if (file === "recovery") return agreementArchiveRecoveryExport(input);
      if (file === "evidence") {
        const result = await agreementArchiveRecoveryExport(input, false);
        const manifest = result.manifest;
        if (!manifest)
          throw new TenantError(
            "not_ready",
            "Archive manifest unavailable.",
            409,
          );
        let bytes: Buffer;
        try {
          bytes = await captureArchiveRecordEvidence(
            manifest,
            context.transport.fetch,
          );
        } catch {
          throw new TenantError(
            "not_ready",
            "Dual could not confirm the archive evidence for this download.",
            409,
          );
        }
        return new Response(Uint8Array.from(bytes), {
          headers: {
            "cache-control": "private, no-store",
            "content-disposition":
              "attachment; filename=signudoc-archive-evidence.json",
            "content-type": "application/json",
            "x-content-type-options": "nosniff",
            "x-signudoc-evidence-sha256": archiveDigest(bytes),
          },
        });
      }
      if (
        file === "encrypted" || file === "filebase" || file === "gcs" || file === "ipfs"
      ) {
        const bytes = await agreementArchiveEncryptedCopy(input, file);
        return new Response(new Blob([Uint8Array.from(bytes)]).stream(), {
          headers: {
            "cache-control": "private, no-store",
            "content-disposition":
              "attachment; filename=signudoc-archive-ciphertext.json",
            "content-type": "application/json",
            "x-content-type-options": "nosniff",
          },
        });
      }
      return {
        archive: {
          ...(await readAgreementArchive(input)),
          network: workspaceNetwork(context.transport.bases),
        },
      };
    },
  });
}

export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params;
  return tenantWrite(request, {
    category,
    limits: { write: 6 },
    maxBodyBytes: 32 * 1024,
    run: async ({ body, context, presence }) => {
      const input = { context, presence, envelopeId: agreementId(id) };
      if (new URL(request.url).searchParams.get("upload") === "encrypted") {
        const archive = await readAgreementArchive(input);
        if (archive.state !== "available" || !archive.ownerEncryption)
          throw new TenantError(
            "not_ready",
            "Encrypted archive uploads are unavailable for this agreement.",
            409,
          );
        const query = new URL(request.url).searchParams;
        const mainnet = workspaceNetwork(context.transport.bases) === "mainnet";
        const upload = mainnet
          ? encryptedUploadSchema.parse({
              uploadKey:
                archive.ownerEncryption.uploadPrefix +
                query.get("assetSha256") +
                ".json",
              assetSha256: query.get("assetSha256"),
              sealedPdfSha256: archive.ownerEncryption.sealedPdfSha256,
            })
          : undefined;
        if (mainnet)
          await authorizeArchiveUpload(input, {
            action: "archive",
            revision: 0,
            retainedUntil: Number(query.get("retainedUntil")),
            mainnetReviewSha256: query.get("review") ?? undefined,
            encryptedUpload: upload,
          });
        const policy = archiveUploadPolicy(
          archive.ownerEncryption.uploadPrefix,
        );
        try {
          return await authorizeDirectUpload({
            body,
            request,
            policy: {
              ...policy,
              accepts: (key) =>
                policy.accepts(key) && (!upload || key === upload.uploadKey),
            },
          });
        } catch (error) {
          if (error instanceof DirectUploadRequestError)
            throw new TenantError("invalid_request", error.message, 400);
          throw error;
        }
      }
      const parsed = commandSchema.safeParse(body);
      if (
        !parsed.success ||
        (!["check", "review_fees"].includes(parsed.data.action) &&
          !parsed.data.confirm)
      )
        throw new TenantError(
          "invalid_request",
          "Confirm the archive action and its revision.",
          400,
        );
      const command = parsed.data;
      if (command.action === "review_fees") {
        if (!command.requestedAction)
          throw new TenantError(
            "invalid_request",
            "Select an archive action to review.",
            400,
          );
        return {
          review: await reviewAgreementArchiveFees(input, {
            ...command,
            action: command.requestedAction,
          }),
        };
      }
      return {
        archive: {
          ...(await changeAgreementArchive(input, {
            ...command,
            action: command.action,
          })),
          network: workspaceNetwork(context.transport.bases),
        },
      };
    },
  });
}
