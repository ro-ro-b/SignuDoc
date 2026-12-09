import { recentDocuments } from "@/lib/demo-statement/journal";
import { DOCUMENT_MAX_BASE64_BYTES } from "@/lib/demo-statement/policy";
import {
  documentHistoryItem,
  issueDocument,
  requireDocumentWorkspace,
  reviewDocumentFees,
} from "@/lib/demo-statement/service";
import { withTenantWorkDeadline } from "@/lib/dual-tenant/context";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { NO_STORE } from "@/lib/dual-workspace/http";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";

export const maxDuration = 60;

export function GET(request: Request) {
  return tenantOwnerRead(request, {
    category: "document_issuance_list",
    run: async ({ context, presence }) => {
      const workspaceId = requireDocumentWorkspace(context, presence);
      const view =
        new URL(request.url).searchParams.get("view") === "dashboard"
          ? "dashboard"
          : "recent";
      const rows = await recentDocuments(
        context.database,
        workspaceId,
        view,
        workspaceNetwork(context.transport.bases),
      );
      return { workspaceId, documents: rows.map(documentHistoryItem) };
    },
  });
}

export function POST(request: Request) {
  return tenantWrite(request, {
    category: "document_issuance_create",
    maxBodyBytes: DOCUMENT_MAX_BASE64_BYTES + 1024,
    run: async ({ context, presence, body }) => {
      if (body.action === "review_fees")
        return reviewDocumentFees(context, presence, body);
      const result = await issueDocument(
        withTenantWorkDeadline(context, context.now() + 47_000),
        presence,
        body,
        { allowMainnetOwnerApproval: true },
      );
      return Response.json(result, {
        status: result.status === "issued" ? 200 : 202,
        headers: NO_STORE,
      });
    },
  });
}
