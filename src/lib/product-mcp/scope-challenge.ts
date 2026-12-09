import { TenantError } from "../dual-tenant/protocol.ts";
import { isHostedReviewFlowScope, type WorkspaceMcpScope } from "./grant-options.ts";

export function oauthToolScopes(scope: WorkspaceMcpScope) {
  const scopes =
    scope === "workspace:read" || scope === "jobs:receipt" || isHostedReviewFlowScope(scope)
      ? [scope]
      : ["workspace:read", scope];
  return { securitySchemes: [{ type: "oauth2", scopes }] };
}

export class WorkspaceScopeRequired extends TenantError {
  readonly challenge: string;
  constructor(origin: string, scope: WorkspaceMcpScope) {
    super(
      "forbidden",
      `The owner has not granted ${scope} to this connection.`,
      403,
    );
    const requested =
      oauthToolScopes(scope).securitySchemes[0].scopes.join(" ");
    this.challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp/connect", error="insufficient_scope", scope="${requested}", error_description="Approve the requested permission in SignuDoc to continue."`;
  }
}

export function scopeChallengeMetadata(error: unknown) {
  return error instanceof WorkspaceScopeRequired
    ? { _meta: { "mcp/www_authenticate": [error.challenge] } }
    : {};
}
