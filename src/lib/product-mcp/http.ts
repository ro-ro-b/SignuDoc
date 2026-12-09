import { handleStatelessMcp } from "@/lib/agent-quote-mcp/transport";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { clientAddress, limitRequest } from "@/lib/dual-workspace/http";
import {
  preflightWorkspaceMcp,
  workspaceMcpInstallation,
} from "@/lib/product-mcp/grants";
import { createProductServer } from "@/lib/product-mcp/server";
import type { HostedReviewFlowScope } from "@/lib/product-mcp/grant-options";

const nativeConnectPath = "/api/mcp/connect";

function nativeAuthorizationRequired(origin: string) {
  const resourceMetadata =
    origin + "/.well-known/oauth-protected-resource" + nativeConnectPath;
  return new Response(null, {
    status: 401,
    headers: {
      "cache-control": "private, no-store",
      "www-authenticate": `Bearer resource_metadata="${resourceMetadata}"`,
    },
  });
}

function nativeAuthorizationError(error: TenantError, origin: string) {
  if (error.status === 401) return nativeAuthorizationRequired(origin);
  return Response.json(
    { error: error.message },
    { status: error.status, headers: { "cache-control": "private, no-store" } },
  );
}

export async function handleProductMcp(request: Request, native = false) {
  const installation = workspaceMcpInstallation();
  if (!installation)
    return new Response(null, {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  const limited = await limitRequest(request, [
    {
      category: "product-mcp",
      key: [clientAddress(request)],
      limit: 120,
      windowMs: 60_000,
    },
  ]);
  if (limited) return limited;
  let receiptOnly = false;
  let flowScope: HostedReviewFlowScope | undefined;
  if (native) {
    try {
      ({ receiptOnly, flowScope } = await preflightWorkspaceMcp(request));
    } catch (error) {
      if (error instanceof TenantError)
        return nativeAuthorizationError(error, installation.origin);
      return new Response(null, {
        status: 503,
        headers: { "cache-control": "private, no-store" },
      });
    }
  }
  const limit = /^Bearer sdoc_mcp_[A-Za-z0-9_-]{43}$/i.test(
    request.headers.get("authorization") ?? "",
  )
    ? 3 * 1024 * 1024
    : 64 * 1024;
  return handleStatelessMcp(
    request,
    () => createProductServer(request, installation, receiptOnly, flowScope),
    installation.origin,
    limit,
  );
}
