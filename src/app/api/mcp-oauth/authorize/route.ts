import { beginWorkspaceMcpOAuth } from "@/lib/product-mcp/oauth";
import {
  OAUTH_HEADERS,
  workspaceMcpOAuthRoute,
} from "@/lib/product-mcp/oauth-http";
export const dynamic = "force-dynamic";

const escapeAttribute = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

export function GET(request: Request) {
  return workspaceMcpOAuthRoute(
    request,
    "/api/mcp-oauth/authorize",
    async () => {
      const location = await beginWorkspaceMcpOAuth(
        new URL(request.url).search,
      );
      // A cross-site redirect chain cannot carry the Strict workspace cookie.
      // First commit a document on this origin; its link can then open consent
      // with the existing session. Continuing never approves the connection.
      if (
        request.headers.get("sec-fetch-site") === "cross-site" &&
        request.headers.get("sec-fetch-mode") === "navigate" &&
        request.headers.get("sec-fetch-dest") === "document"
      ) {
        const destination = new URL(location);
        if (
          destination.origin !== new URL(request.url).origin ||
          destination.pathname !== "/workspace/agent-consent"
        ) {
          throw new Error("Unexpected OAuth consent destination");
        }
        return new Response(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Continue to SignuDoc</title></head><body><main><h1>Connect your app to SignuDoc</h1><p>Continue to choose your workspace permissions. You will review and approve access on the next screen.</p><p><a href="${escapeAttribute(destination.pathname + destination.search)}">Continue to SignuDoc</a></p></main></body></html>`,
          {
            headers: {
              ...OAUTH_HEADERS,
              "content-type": "text/html; charset=utf-8",
              "content-security-policy":
                "default-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
            },
          },
        );
      }
      return new Response(null, {
        status: 302,
        headers: {
          ...OAUTH_HEADERS,
          location,
        },
      });
    },
    true,
  );
}
