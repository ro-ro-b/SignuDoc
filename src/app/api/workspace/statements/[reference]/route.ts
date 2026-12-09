import { issuedStatementFile } from "@/lib/demo-statement/journal";
import { DEMO_STATEMENT_REFERENCE } from "@/lib/demo-statement/policy";
import { requireDemoStatementWorkspace } from "@/lib/demo-statement/service";
import { tenantOwnerRead } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { NO_STORE } from "@/lib/dual-workspace/http";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ reference: string }> },
) {
  const { reference } = await params;
  return tenantOwnerRead(request, {
    category: "demo_statement_download",
    run: async ({ context, presence }) => {
      const workspaceId = requireDemoStatementWorkspace(context, presence);
      const file = DEMO_STATEMENT_REFERENCE.test(reference)
        ? await issuedStatementFile(context.database, workspaceId, reference)
        : null;
      if (!file) {
        throw new TenantError(
          "not_found",
          "This issued statement could not be found.",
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
