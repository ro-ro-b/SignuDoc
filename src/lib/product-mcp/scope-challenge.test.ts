import assert from "node:assert/strict";
import { test } from "node:test";
import { TenantError } from "../dual-tenant/protocol.ts";
import { domainResult } from "./result.ts";
import { oauthToolScopes, WorkspaceScopeRequired } from "./scope-challenge.ts";

test("the owner can approve a missing supplier permission for the issuing product", async () => {
  const source = "https://signudoc-agents-sandbox.vercel.app";
  const result = await domainResult(async () => {
    throw new WorkspaceScopeRequired(source, "quotes:supply");
  });
  assert.equal(result.isError, true);
  const metadata = result._meta?.["mcp/www_authenticate"] as string[];
  assert.match(
    metadata[0],
    /resource_metadata="https:\/\/signudoc-agents-sandbox\.vercel\.app\/\.well-known\/oauth-protected-resource\/api\/mcp\/connect"/,
  );
  assert.ok(metadata[0].includes('scope="workspace:read quotes:supply"'));
  assert.deepEqual(
    oauthToolScopes("documents:issue").securitySchemes[0].scopes,
    ["workspace:read", "documents:issue"],
  );
  const unauthorizedRecord = await domainResult(async () => {
    throw new TenantError(
      "forbidden",
      "This belongs to a different supplier.",
      403,
    );
  });
  assert.equal(unauthorizedRecord._meta, undefined);
});
