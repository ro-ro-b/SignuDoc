import { tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import {
  consentWorkspaceMcpOAuth,
  WorkspaceMcpOAuthError,
} from "@/lib/product-mcp/oauth";
export const dynamic = "force-dynamic";
export const maxDuration = 30;
export function POST(request: Request) {
  return tenantWrite(request, {
    category: "workspace_mcp_oauth_consent",
    maxBodyBytes: 12_288,
    limits: { write: 12 },
    run: async ({ body, context, presence }) => {
      try {
        return await consentWorkspaceMcpOAuth(request, context, presence, body);
      } catch (error) {
        if (error instanceof WorkspaceMcpOAuthError)
          throw new TenantError("invalid_request", error.message, error.status);
        throw error;
      }
    },
  });
}
