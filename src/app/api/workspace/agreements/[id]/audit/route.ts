import { exportVerifiedWorkspaceAudit } from "@/lib/dual-tenant/audit-export";
import { tenantRead } from "@/lib/dual-tenant/http";
import { buildContentDisposition } from "@/lib/services/storage";

export const maxDuration = 30;

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return tenantRead(request, {
    category: "dual_tenant_audit_export",
    run: async ({ context, presence }) => {
      const file = await exportVerifiedWorkspaceAudit(context, presence, id);
      return new Response(file.body, { headers: {
        "cache-control": "private, no-store",
        "content-disposition": buildContentDisposition(file.fileName, "attachment"),
        "content-type": "text/csv; charset=utf-8",
        "x-content-type-options": "nosniff",
      } });
    },
  });
}
