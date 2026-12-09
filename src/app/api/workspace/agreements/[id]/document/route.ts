import { requireTenantEnvelope } from "@/lib/dual-tenant/draft";
import { tenantRead } from "@/lib/dual-tenant/http";
import { buildContentDisposition } from "@/lib/services/storage";

// The document of one of the workspace's agreements, as uploaded, for the
// sender to look at. Only the workspace that owns it can read it.

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, routeContext: RouteContext) {
  const { id } = await routeContext.params;

  return tenantRead(request, {
    category: "dual_tenant_document",
    run: async ({ context, presence }) => {
      const envelope = await requireTenantEnvelope(
        context.database,
        presence.workspace.id,
        id,
      );
      const object = await context
        .storage()
        .getObjectStream(envelope.sourcePdfKey);
      const headers = new Headers({
        "cache-control": "private, no-store",
        "content-disposition": buildContentDisposition(
          envelope.sourcePdfFilename,
          "inline",
        ),
        "content-type": "application/pdf",
        "x-content-type-options": "nosniff",
      });

      if (typeof object.contentLength === "number") {
        headers.set("content-length", String(object.contentLength));
      }

      return new Response(object.stream, { headers, status: 200 });
    },
  });
}
