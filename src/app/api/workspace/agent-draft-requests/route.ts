import {
  listOwnerAgentDraftRequests,
  requestAgentDraft,
} from "@/lib/agent-template-requests/requests";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { workspaceMcpRequestInstallation } from "@/lib/product-mcp/grants";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const disabled = () =>
  new Response(null, {
    status: 404,
    headers: { "cache-control": "private, no-store" },
  });

export function GET(request: Request) {
  if (!workspaceMcpRequestInstallation(request, true)) return disabled();
  return tenantOwnerRead(request, {
    category: "workspace_agent_draft_requests",
    run: ({ context, presence }) =>
      listOwnerAgentDraftRequests(request, context, presence),
  });
}

export function POST(request: Request) {
  if (!workspaceMcpRequestInstallation(request)) return disabled();
  return tenantWrite(request, {
    category: "workspace_agent_draft_request",
    maxBodyBytes: 16 * 1024,
    limits: { write: 12 },
    run: ({ body, context, presence }) =>
      requestAgentDraft(request, context, presence, body),
  });
}
