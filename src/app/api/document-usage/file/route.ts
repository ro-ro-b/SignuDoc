import { tenantOwnerRead } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { NO_STORE } from "@/lib/dual-workspace/http";
import {
  requireUsageContext,
  usageAvailable,
} from "@/lib/document-usage/access";
import { readQuoteFile } from "@/lib/document-usage/store";
import { uuid } from "@/lib/private-agent-room/protocol";

export const dynamic = "force-dynamic";
export function GET(request: Request) {
  if (!usageAvailable()) return new Response(null, { status: 404 });
  return tenantOwnerRead(request, {
    category: "document_usage_pdf",
    async run({ context, presence: { workspace } }) {
      const q = new URL(request.url).searchParams;
      requireUsageContext(context, workspace.id, q.get("expectedWorkspaceId"));
      const id = uuid.safeParse(q.get("documentId")),
        version = Number(q.get("version"));
      if (
        !id.success ||
        !Number.isSafeInteger(version) ||
        version < 1 ||
        version > 2147483647
      )
        throw new TenantError(
          "invalid_request",
          "Choose a saved quote version.",
          400,
        );
      const file = await readQuoteFile(
        context.database,
        workspace,
        id.data,
        version,
      );
      return new Response(new Uint8Array(file.contents), {
        headers: {
          ...NO_STORE,
          "content-type": "application/pdf",
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.filename).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16))}`,
          "x-content-type-options": "nosniff",
          "x-document-sha256": file.sha256,
        },
      });
    },
  });
}
