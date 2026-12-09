import { redeemWorkspaceMcpOAuth } from "@/lib/product-mcp/oauth";
import {
  OAUTH_HEADERS,
  readWorkspaceMcpOAuthBody,
  workspaceMcpOAuthRoute,
} from "@/lib/product-mcp/oauth-http";
export const dynamic = "force-dynamic";
export const maxDuration = 30;
export function POST(request: Request) {
  return workspaceMcpOAuthRoute(request, "/api/mcp-oauth/token", async () =>
    Response.json(
      await redeemWorkspaceMcpOAuth(
        (await readWorkspaceMcpOAuthBody(request, "form")) as URLSearchParams,
      ),
      { headers: OAUTH_HEADERS },
    ),
  );
}
