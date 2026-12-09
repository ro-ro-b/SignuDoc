import {
  accountGrantManagement,
  ClassicMcpError,
} from "@/lib/classic-mcp/grants";
import { trustedClassicMcpOrigin } from "@/lib/classic-mcp/installation";
import { hasJsonBody, isSameOriginRequest } from "@/lib/security/same-origin";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { getClientIpAddress } from "@/lib/security/request";
import { readLimitedBody } from "@/lib/utils/limited-body";

export const dynamic = "force-dynamic";
const headers = { "cache-control": "private, no-store" };
async function manage(request: Request) {
  if (!trustedClassicMcpOrigin(request))
    return new Response(null, { status: 404, headers });
  try {
    let body: unknown;
    if (request.method === "POST") {
      if (
        !isSameOriginRequest(request) ||
        request.headers.get("origin") !== new URL(request.url).origin
      )
        throw new ClassicMcpError(
          "Open agent access in your account settings.",
          403,
        );
      if (!hasJsonBody(request)) throw new ClassicMcpError("Send JSON.", 415);
      const bytes = await readLimitedBody(request, 2048);
      if (!bytes) throw new ClassicMcpError("The request is too large.", 413);
      try {
        body = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw new ClassicMcpError("Send valid JSON.", 400);
      }
      if (
        !(
          await consumeRateLimit({
            key:
              "classic-mcp-manage:" +
              (getClientIpAddress(request.headers) ?? "unknown"),
            limit: 36,
            windowMs: 60_000,
          })
        ).allowed
      )
        throw new ClassicMcpError(
          "Too many connection changes. Try again in a minute.",
          429,
        );
    }
    const result = await accountGrantManagement(request, body);
    if (result instanceof Response) {
      result.headers.set("cache-control", headers["cache-control"]);
      return result;
    }
    return Response.json(result, { headers });
  } catch (error) {
    const safe =
      error instanceof ClassicMcpError
        ? error
        : new ClassicMcpError(
            "The account connection could not be confirmed.",
            503,
          );
    return Response.json(
      { error: safe.message },
      { status: safe.status, headers },
    );
  }
}
export const GET = manage;
export const POST = manage;
