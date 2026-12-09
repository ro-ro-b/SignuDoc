import { registerWorkspaceMcpOAuthClient } from "@/lib/product-mcp/oauth";
import {
  OAUTH_HEADERS,
  readWorkspaceMcpOAuthBody,
  workspaceMcpOAuthRoute,
} from "@/lib/product-mcp/oauth-http";
export const dynamic = "force-dynamic";
export function POST(request: Request) {
  return workspaceMcpOAuthRoute(request, "/api/mcp-oauth/register", async () =>
    Response.json(
      await registerWorkspaceMcpOAuthClient(
        await readWorkspaceMcpOAuthBody(request, "json"),
      ),
      { status: 201, headers: OAUTH_HEADERS },
    ),
  );
}
