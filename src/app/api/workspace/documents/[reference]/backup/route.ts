import {
  DOCUMENT_BACKUP_MAX_BODY_BYTES,
  documentBackupCommand,
} from "@/lib/demo-statement/document-backup-contract";
import {
  readDocumentBackupHealth,
  runDocumentBackup,
} from "@/lib/demo-statement/document-ipfs";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { NO_STORE } from "@/lib/dual-workspace/http";

export const maxDuration = 120;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ reference: string }> },
) {
  const { reference } = await params;
  return tenantOwnerRead(request, {
    category: "document_encrypted_backup_health",
    run: ({ context, presence }) =>
      readDocumentBackupHealth(context, presence, reference),
  });
}

export function POST(
  request: Request,
  { params }: { params: Promise<{ reference: string }> },
) {
  return tenantWrite(request, {
    category: "document_encrypted_backup",
    limits: { write: 10 },
    maxBodyBytes: DOCUMENT_BACKUP_MAX_BODY_BYTES,
    run: async ({ context, presence, body }) => {
      const command = documentBackupCommand.safeParse(body);
      if (!command.success) {
        throw new TenantError(
          "invalid_request",
          "Provide a valid encrypted backup request.",
          400,
        );
      }
      const { reference } = await params;
      const result = await runDocumentBackup(
        context,
        presence,
        reference,
        command.data,
      );
      if (!("readback" in result) || !result.readback) return result;
      return new Response(Uint8Array.from(result.readback), {
        headers: {
          ...NO_STORE,
          "content-type": "application/octet-stream",
          "x-content-type-options": "nosniff",
          "x-signudoc-file-sha256": result.fileSha256,
        },
      });
    },
  });
}
