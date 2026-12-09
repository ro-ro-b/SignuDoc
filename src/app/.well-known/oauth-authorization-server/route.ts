import { workspaceMcpOAuthMetadata } from "@/lib/product-mcp/oauth";
import {
  OAUTH_HEADERS,
  workspaceMcpOAuthRoute,
} from "@/lib/product-mcp/oauth-http";
export const dynamic = "force-dynamic";
export function GET(request: Request) {
  return workspaceMcpOAuthRoute(
    request,
    "/.well-known/oauth-authorization-server",
    () =>
      Response.json(workspaceMcpOAuthMetadata(), { headers: OAUTH_HEADERS }),
  );
}
