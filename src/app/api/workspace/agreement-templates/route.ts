import { tenantRead } from "@/lib/dual-tenant/http";
import { listTenantTemplates } from "@/lib/dual-tenant/templates";

// A workspace's agreement templates. The workspace is the signed-in
// session's own; nothing in the request can name another. Each template
// gives its role labels in signing order (none when they cannot be used)
// and carries no guest, file, digest or record.

export async function GET(request: Request) {
  return tenantRead(request, {
    category: "dual_tenant_templates",
    run: async ({ context, presence }) => ({
      templates: await listTenantTemplates(
        context.database,
        presence.workspace.id,
      ),
    }),
  });
}
