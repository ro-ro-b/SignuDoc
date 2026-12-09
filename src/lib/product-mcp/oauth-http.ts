import { TenantError } from "../dual-tenant/protocol.ts";
import { clientAddress, limitRequest } from "../dual-workspace/http.ts";
import { readLimitedBody } from "../utils/limited-body.ts";
import {
  WorkspaceMcpOAuthError,
  assertWorkspaceMcpOAuthEndpoint,
} from "./oauth.ts";

export const OAUTH_HEADERS = {
  "cache-control": "private, no-store",
  pragma: "no-cache",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
export async function workspaceMcpOAuthRoute(
  request: Request,
  path: string,
  run: () => Promise<Response> | Response,
  allowQuery = false,
) {
  try {
    assertWorkspaceMcpOAuthEndpoint(request, path, allowQuery);
    const blocked = await limitRequest(request, [
      {
        category: "workspace-mcp-oauth:" + path,
        key: [clientAddress(request)],
        limit: path.endsWith("register") ? 10 : 60,
        windowMs: 60_000,
      },
    ]);
    if (blocked) return blocked;
    return await run();
  } catch (error) {
    if (error instanceof WorkspaceMcpOAuthError)
      return Response.json(
        { error: error.error, error_description: error.message },
        { status: error.status, headers: OAUTH_HEADERS },
      );
    if (error instanceof TenantError)
      return Response.json(
        { error: "access_denied", error_description: error.message },
        { status: error.status, headers: OAUTH_HEADERS },
      );
    // Never log OAuth request URLs, bodies, codes or bearer credentials.
    return Response.json(
      {
        error: "server_error",
        error_description:
          "The connection could not be completed. Start again from your agent.",
      },
      { status: 500, headers: OAUTH_HEADERS },
    );
  }
}
export async function readWorkspaceMcpOAuthBody(
  request: Request,
  format: "json" | "form",
) {
  const contentType = request.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  const expected =
    format === "json"
      ? "application/json"
      : "application/x-www-form-urlencoded";
  if (contentType !== expected)
    throw new WorkspaceMcpOAuthError(
      "invalid_request",
      "Use the endpoint's required content type.",
      415,
    );
  const bytes = await readLimitedBody(request, 8192);
  if (!bytes)
    throw new WorkspaceMcpOAuthError(
      "invalid_request",
      "Request too large.",
      413,
    );
  const text = new TextDecoder().decode(bytes);
  if (format === "form") return new URLSearchParams(text);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new WorkspaceMcpOAuthError(
      "invalid_request",
      "Send a valid JSON registration.",
    );
  }
}
