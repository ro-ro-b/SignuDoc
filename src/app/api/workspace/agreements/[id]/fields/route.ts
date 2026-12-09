import { replaceTenantDraftFields } from "@/lib/dual-tenant/fields";
import { tenantWrite } from "@/lib/dual-tenant/http";

// The fields of one of the workspace's drafts, as its editor saves them:
// {"fields": [...]}, the same request and answer as any envelope's fields.
// Only while it is a draft not yet recorded on Dual.

type RouteContext = { params: Promise<{ id: string }> };

export async function PUT(request: Request, routeContext: RouteContext) {
  const { id } = await routeContext.params;

  return tenantWrite(request, {
    category: "dual_tenant_fields",
    // The editor saves as the sender works, the whole layout each time.
    limits: { write: 120 },
    maxBodyBytes: 512 * 1024,
    run: async ({ body, context, presence }) =>
      replaceTenantDraftFields(context, presence, id, body),
  });
}
