import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  isWorkspaceMcpLoopbackRedirect,
  isWorkspaceMcpOAuthRedirect,
  parseWorkspaceMcpOAuthQuery,
  requestedHostedReviewFlowScope,
} from "./oauth.ts";

const resource = "https://sandbox.example/api/mcp/connect";
function query(patch: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: "code",
    client_id: randomUUID(),
    redirect_uri: "http://127.0.0.1:45678/callback",
    resource,
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
    state: "application-state",
    ...patch,
  });
}
test("native redirects are exact HTTP loopback URLs with explicit ports", () => {
  for (const uri of [
    "http://127.0.0.1:45678/callback",
    "http://localhost:45678/callback",
    "http://[::1]:45678/callback",
  ])
    assert.equal(isWorkspaceMcpLoopbackRedirect(uri), true, uri);
  for (const uri of [
    "https://evil.example/callback",
    "http://127.0.0.1/callback",
    "http://127.1:45678/callback",
    "http://127.0.0.1.evil.example:45678/callback",
    "http://user@127.0.0.1:45678/callback",
    "http://127.0.0.1:45678/callback#fragment",
    "http://127.0.0.1:45678/callback?next=evil",
    "https://localhost:45678/callback",
    "http://localhost:0/callback/../callback",
  ])
    assert.equal(isWorkspaceMcpLoopbackRedirect(uri), false, uri);
});
for (const redirect of [
  "https://claude.ai/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
]) {
  test(`hosted OAuth accepts the exact callback ${redirect}, without URL normalization or metadata discovery`, () => {
    const { hostname } = new URL(redirect);
    assert.equal(isWorkspaceMcpOAuthRedirect(redirect), true);
    assert.equal(isWorkspaceMcpLoopbackRedirect(redirect), false);
    assert.deepEqual(
      parseWorkspaceMcpOAuthQuery(
        query({ redirect_uri: redirect }).toString(),
        resource,
      ).scopes,
      ["workspace:read"],
    );
    for (const uri of [
      redirect.replace("https:", "http:"),
      redirect + "/",
      redirect + "?next=evil",
      redirect + "#fragment",
      redirect.replace(hostname, hostname + ":443"),
      redirect.replace(hostname, hostname.toUpperCase()),
      redirect.replace(hostname, hostname + "."),
      redirect.replace("https://", "https://user@"),
      redirect.replace(hostname, hostname + ".evil.example"),
      "https://chatgpt.com/connector/oauth/some-callback-id",
      "https://chatgpt.com/connector_platform_oauth_%72edirect",
      "https://chatgpt.com/other/../connector_platform_oauth_redirect",
      "http://claude.ai/api/mcp/auth_callback",
      "https://claude.ai/api/mcp/auth_callback/",
      "https://claude.ai/api/mcp/auth_callback?next=evil",
      "https://claude.ai/api/mcp/auth_callback#fragment",
      "https://claude.ai:443/api/mcp/auth_callback",
      "https://CLAUDE.ai/api/mcp/auth_callback",
      "https://claude.ai./api/mcp/auth_callback",
      "https://user@claude.ai/api/mcp/auth_callback",
      "https://claude.ai.evil.example/api/mcp/auth_callback",
      "https://claude.ai/api/mcp/../mcp/auth_callback",
      "https://claude.ai/api/mcp/%61uth_callback",
      "https://claude.ai/oauth/client-metadata",
      "https://evil.example/callback",
    ]) {
      assert.equal(isWorkspaceMcpOAuthRedirect(uri), false, uri);
      assert.throws(() =>
        parseWorkspaceMcpOAuthQuery(
          query({ redirect_uri: uri }).toString(),
          resource,
        ),
      );
    }
    assert.throws(() =>
      parseWorkspaceMcpOAuthQuery(
        query({
          client_id: "https://claude.ai/oauth/client-metadata",
          redirect_uri: redirect,
        }).toString(),
        resource,
      ),
    );
  });
}
test("authorization requires exact resource, S256, supported scopes and unique parameters", () => {
  const original = query();
  assert.deepEqual(
    parseWorkspaceMcpOAuthQuery(original.toString(), resource).scopes,
    ["workspace:read"],
  );
  const reordered = new URLSearchParams(original);
  reordered.sort();
  assert.equal(
    parseWorkspaceMcpOAuthQuery(reordered.toString(), resource).queryHash,
    parseWorkspaceMcpOAuthQuery(original.toString(), resource).queryHash,
  );
  for (const patch of [
    { resource: "https://mainnet.example/api/mcp/connect" },
    { resource: "https://sandbox.example/api/mcp" },
    { code_challenge_method: "plain" },
    { code_challenge: "short" },
    { response_type: "token" },
    { scope: "workspace:operate" },
    { scope: "workspace:read offline_access" },
    { scope: "workspace:read openid" },
    { scope: "workspace:read workspace:read" },
  ] as Record<string, string>[])
    assert.throws(() =>
      parseWorkspaceMcpOAuthQuery(query(patch).toString(), resource),
    );
  original.append("resource", resource);
  assert.throws(() =>
    parseWorkspaceMcpOAuthQuery(original.toString(), resource),
  );
  assert.throws(() =>
    parseWorkspaceMcpOAuthQuery(
      query({ unknown: "value" }).toString(),
      resource,
    ),
  );
});

test("ChatGPT's locale hint is optional, bounded and bound to the authorization request", () => {
  const request = query({
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
    ui_locales: "en-US en",
  });
  const parsed = parseWorkspaceMcpOAuthQuery(request.toString(), resource);
  assert.deepEqual(parsed.scopes, ["workspace:read"]);
  request.delete("ui_locales");
  assert.notEqual(
    parseWorkspaceMcpOAuthQuery(request.toString(), resource).queryHash,
    parsed.queryHash,
  );
  for (const locale of ["", "en-US\nfr", "en_US", "en ".repeat(50) + "en"]) {
    request.set("ui_locales", locale);
    assert.throws(() =>
      parseWorkspaceMcpOAuthQuery(request.toString(), resource),
    );
  }
  request.set("ui_locales", "en-US");
  request.append("ui_locales", "en");
  assert.throws(() =>
    parseWorkspaceMcpOAuthQuery(request.toString(), resource),
  );
});

test("paired review roles follow the exact callback and requested permission", () => {
  const buyer = "https://chatgpt.com/connector_platform_oauth_redirect";
  const reviewer = "https://claude.ai/api/mcp/auth_callback";
  const scopes = "workspace:read jobs:flow-buyer jobs:flow-reviewer";
  const parsed = (redirectUri: string, scope: string) =>
    parseWorkspaceMcpOAuthQuery(
      query({ redirect_uri: redirectUri, scope }).toString(),
      resource,
    );

  assert.deepEqual(parsed(buyer, "jobs:flow-buyer").scopes, [
    "jobs:flow-buyer",
  ]);
  assert.deepEqual(parsed(reviewer, "jobs:flow-reviewer").scopes, [
    "jobs:flow-reviewer",
  ]);
  assert.equal(
    requestedHostedReviewFlowScope(buyer, parsed(buyer, scopes).scopes),
    "jobs:flow-buyer",
  );
  assert.equal(
    requestedHostedReviewFlowScope(reviewer, parsed(reviewer, scopes).scopes),
    "jobs:flow-reviewer",
  );
  assert.equal(
    requestedHostedReviewFlowScope(buyer, [
      "workspace:read",
      "jobs:flow-reviewer",
    ]),
    null,
  );
  assert.throws(() => parsed(buyer, "jobs:flow-reviewer"), {
    error: "invalid_scope",
  });
  assert.throws(() => parsed(reviewer, "jobs:flow-buyer"), {
    error: "invalid_scope",
  });
  assert.throws(
    () => parsed("http://127.0.0.1:45678/callback", "jobs:flow-buyer"),
    { error: "invalid_scope" },
  );
});
