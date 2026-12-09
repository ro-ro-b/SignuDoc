import { workspaceMcpRequestInstallation } from "@/lib/product-mcp/grants";
import { supportedWorkspaceMcpScopes } from "@/lib/product-mcp/grant-options";
import { currentSignuDocApp } from "@/lib/signudoc-app";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  const installation = workspaceMcpRequestInstallation(request);
  if (!installation)
    return new Response(null, {
      status: 404,
      headers: { "cache-control": "private, no-store" },
    });
  return Response.json(
    {
      resource: installation.origin + "/api/mcp/connect",
      authorization_servers: [installation.origin],
      scopes_supported: supportedWorkspaceMcpScopes(
        installation.network,
        currentSignuDocApp(),
      ),
    },
    { headers: { "cache-control": "public, max-age=300" } },
  );
}
