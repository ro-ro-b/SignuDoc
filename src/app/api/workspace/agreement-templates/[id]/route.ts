import { tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import {
  createTenantDraftFromTemplate,
  deleteTenantTemplate,
} from "@/lib/dual-tenant/templates";

// One of the workspace's agreement templates.
//   {"action": "use", "title": "...", "guests": [{"name", "email"}, ...]}
//                          a new draft for one new guest per role, in the
//                          roles' signing order: exactly as many guests as
//                          roles (two for a record version 1 template).
//                          Nothing reaches Dual and no one is invited until
//                          Record on Dual, then Send, on that draft.
//   {"action": "delete"}   the template and its own copy of the PDF

// Using one reads its PDF and checks it, as an upload is.
export const maxDuration = 30;

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, routeContext: RouteContext) {
  const { id } = await routeContext.params;

  return tenantWrite(request, {
    category: "dual_tenant_template",
    run: async ({ body, context, presence }) => {
      switch (body.action) {
        case "use":
          return createTenantDraftFromTemplate(context, presence, id, {
            guests: body.guests,
            routingValue: body.routingValue,
            title: body.title,
          });
        case "delete":
          await deleteTenantTemplate(context, presence, id);
          return { deleted: true };
        default:
          throw new TenantError("invalid_request", "Unknown action.", 400);
      }
    },
  });
}
