import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import {
  listWorkspaceMcpGrants,
  manageWorkspaceMcpGrant,
  workspaceMcpRequestInstallation,
} from "@/lib/product-mcp/grants";

export const dynamic = "force-dynamic";
export const maxDuration = 30;
const disabled = () =>
  new Response(null, {
    status: 404,
    headers: { "cache-control": "private, no-store" },
  });

export function GET(request: Request) {
  if (!workspaceMcpRequestInstallation(request)) return disabled();
  return tenantOwnerRead(request, {
    category: "workspace_mcp_grants",
    run: async ({ context, presence }) => ({
      workspaceId: presence.workspace.id,
      grants: await listWorkspaceMcpGrants(request, context, presence),
    }),
  });
}

export function POST(request: Request) {
  if (!workspaceMcpRequestInstallation(request)) return disabled();
  return tenantWrite(request, {
    category: "workspace_mcp_manage",
    maxBodyBytes: 2048,
    limits: { write: 12 },
    run: ({ body, context, presence }) =>
      manageWorkspaceMcpGrant(request, context, presence, body),
  });
}
