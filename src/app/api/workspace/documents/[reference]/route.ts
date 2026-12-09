import { issuedDocumentFile } from "@/lib/demo-statement/journal";
import { DOCUMENT_REFERENCE } from "@/lib/demo-statement/policy";
import { requireSandboxDocumentWorkspace } from "@/lib/demo-statement/service";
import { tenantOwnerRead } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { NO_STORE } from "@/lib/dual-workspace/http";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ reference: string }> },
) {
  const { reference } = await params;
  return tenantOwnerRead(request, {
    category: "document_issuance_download",
    run: async ({ context, presence }) => {
      const workspaceId = requireSandboxDocumentWorkspace(context, presence);
      const file = DOCUMENT_REFERENCE.test(reference)
        ? await issuedDocumentFile(context.database, workspaceId, reference)
        : null;
      if (!file) {
        throw new TenantError(
          "not_found",
          "This issued document could not be found.",
          404,
        );
      }
      return new Response(Uint8Array.from(file.pdf_bytes), {
        headers: {
          ...NO_STORE,
          "content-type": "application/pdf",
          "content-disposition": `attachment; filename="${reference}.pdf"`,
          "x-content-type-options": "nosniff",
        },
      });
    },
  });
}
