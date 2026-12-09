import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { openTestDatabase } from "../db/test-database.ts";
import { replaceDbPoolForTests } from "../db/connection.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import {
  replaceTenantSeamsForTests,
  requireTenantContext,
} from "../dual-tenant/context.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
  signOut,
} from "../dual-workspace/flow.ts";
import { workspaceCookieName } from "../dual-workspace/session.ts";
import { DualStandIn, FAUCET_GRANT_BASE_UNITS } from "../dual-workspace/stand-in.ts";
import { claimFaucet } from "../dual-workspace/faucet.ts";
import { validateWorkflowDeclaration } from "../agent-workflows/definition.ts";
import { recordWorkflowAcceptance } from "../agent-workflows/record-acceptance.ts";
import { buyerPrivateJob } from "../private-agent-room/store.ts";
import {
  claimHostedReviewerJob,
  createHostedReviewerJob,
  submitHostedReviewerDelivery,
} from "../hosted-agent-reviewer/store.ts";
import { sessionIdFor } from "../dual-workspace/crypto.ts";
import { SESSION_LIMITS } from "../dual-workspace/protocol.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { authorizeWorkspaceMcp, manageWorkspaceMcpGrant, preflightWorkspaceMcp } from "./grants.ts";
import {
  beginWorkspaceMcpOAuth,
  consentWorkspaceMcpOAuth,
  listReviewerReceiptChoices,
  readWorkspaceMcpOAuthRequest,
  redeemWorkspaceMcpOAuth,
  registerWorkspaceMcpOAuthClient,
} from "./oauth.ts";

const source = new URL("../../", import.meta.url);
const site = "http://127.0.0.1:3999";
const resource = site + "/api/mcp/connect";

async function oauthBoundaries(t: TestContext, redirect: string) {
  const env = {
    APP_URL: site,
    DUAL_WORKSPACES: "on",
    DUAL_WORKSPACE_NETWORK: "sandbox",
    DUAL_WORKSPACE_SECRET: "local-fictional-oauth-fixture-46-0001",
    DUAL_WORKSPACE_STAND_IN_URL: "http://127.0.0.1:1",
    VERCEL: "0",
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const db = await openTestDatabase();
  replaceDbPoolForTests(db);
  const workspaces: string[] = [];
  const clients: string[] = [];
  t.after(async () => {
    try {
      await db.query(
        "delete from dual_workspace_mcp_oauth_clients where id=any($1::uuid[])",
        [clients],
      );
      await db.query("delete from dual_workspaces where id=any($1::text[])", [
        workspaces,
      ]);
    } finally {
      await db.end();
    }
  });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (/^next\/[a-z-]+$/.test(specifier))
        return next(specifier + ".js", context);
      if (specifier.startsWith("@/"))
        return next(new URL(specifier.slice(2) + ".ts", source).href, context);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  let now = Date.now();
  const nowFn = () => now;
  const peer = new DualStandIn({
    bases: requireTenantContext().workspace.config.bases,
    now: nowFn,
  });
  const seams = { fetch: peer.fetch, now: nowFn, sleep: async () => undefined };
  replaceTenantSeamsForTests(seams);
  t.after(() => replaceTenantSeamsForTests({}));
  const context = requireTenantContext();
  const workspace = context.workspace;
  const cookieName = workspaceCookieName(workspace.config);
  async function owner() {
    const email = `oauth-${randomUUID()}@example.test`;
    const organizationName = `OAuth ${randomUUID().slice(0, 8)}`;
    const start = await startSignup(workspace, null, {
      email,
      organizationName,
      consent: true,
    });
    const token = start.session!.token;
    await confirmEmail(workspace, token, {
      code: peer.latestCode(email, "confirm"),
    });
    const result = await createOrganization(workspace, token, {
      confirm: true,
      organizationName,
    });
    const id = result.session!.row.workspaceId!;
    workspaces.push(id);
    return { id, token };
  }
  async function register(callback = redirect) {
    const result = await registerWorkspaceMcpOAuthClient({
      client_name: "Fixture Codex",
      redirect_uris: [callback],
      token_endpoint_auth_method: "none",
    });
    clients.push(result.client_id);
    return result;
  }
  const client = await register();
  const sender = await owner();
  async function begin(patch: Record<string, string> = {}) {
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirect,
      resource,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: randomUUID(),
      scope: "workspace:read agreements:prepare",
      ...patch,
    });
    const location = await beginWorkspaceMcpOAuth(query.toString());
    const pendingQuery = new URL(location).searchParams.toString();
    return {
      query: pendingQuery,
      verifier,
      state: query.get("state"),
      requestId: new URL(location).searchParams.get("request_id")!,
    };
  }
  function consentRequest(token: string) {
    return new Request(site + "/api/mcp-oauth/consent", {
      method: "POST",
      headers: { origin: site, cookie: `${cookieName}=${token}` },
    });
  }
  async function decide(
    pending: Awaited<ReturnType<typeof begin>>,
    approve = true,
    who = sender,
    patch: Record<string, unknown> = {},
  ) {
    return consentWorkspaceMcpOAuth(
      consentRequest(who.token),
      context,
      await senderPresence(context, who.token),
      {
        query: pending.query,
        expectedWorkspace: who.id,
        approve,
        minutes: 15,
        scopes: ["workspace:read"],
        ...patch,
      },
    );
  }
  function tokenParams(
    pending: Awaited<ReturnType<typeof begin>>,
    location: string,
    patch: Record<string, string> = {},
  ) {
    return new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      redirect_uri: redirect,
      resource,
      code: new URL(location).searchParams.get("code")!,
      code_verifier: pending.verifier,
      ...patch,
    });
  }
  function agent(token: string, path = "/api/mcp/connect") {
    return new Request(site + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token },
    });
  }
  async function issue(who = sender, patch: Record<string, unknown> = {}) {
    const pending = await begin();
    const decision = await decide(pending, true, who, patch);
    return {
      pending,
      decision,
      token: await redeemWorkspaceMcpOAuth(
        tokenParams(pending, decision.redirectUrl),
      ),
    };
  }

  await t.test(
    "HTTP discovery, DCR, authorization and token errors never redirect unregistered URIs",
    async () => {
      const metadata =
        await import("../../app/.well-known/oauth-authorization-server/route.ts");
      const registration =
        await import("../../app/api/mcp-oauth/register/route.ts");
      const authorization =
        await import("../../app/api/mcp-oauth/authorize/route.ts");
      const tokenRoute = await import("../../app/api/mcp-oauth/token/route.ts");
      const response = await metadata.GET(
        new Request(site + "/.well-known/oauth-authorization-server"),
      );
      assert.equal(response.status, 200);
      const metadataBody = await response.json();
      assert.equal(metadataBody.issuer, site);
      assert.equal(
        metadataBody.authorization_response_iss_parameter_supported,
        true,
      );
      const protectedResource =
        await import("../../app/.well-known/oauth-protected-resource/route.ts");
      const protectedResponse = protectedResource.GET(
        new Request(site + "/.well-known/oauth-protected-resource"),
      );
      assert.equal(protectedResponse.status, 200);
      const protectedBody = await protectedResponse.json();
      assert.deepEqual(protectedBody.authorization_servers, [
        metadataBody.issuer,
      ]);
      assert.equal(protectedBody.resource, resource);
      assert.deepEqual(metadataBody.grant_types_supported, [
        "authorization_code",
      ]);
      assert.deepEqual(metadataBody.token_endpoint_auth_methods_supported, [
        "none",
      ]);
      assert.equal(
        metadataBody.client_id_metadata_document_supported,
        undefined,
      );
      assert.equal(
        metadataBody.scopes_supported.includes("offline_access"),
        false,
      );
      assert.equal(metadataBody.scopes_supported.includes("openid"), false);
      const bad = await registration.POST(
        new Request(site + "/api/mcp-oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            redirect_uris: ["https://evil.example/callback"],
          }),
        }),
      );
      assert.equal(bad.status, 400);
      const wrongOrigin = await authorization.GET(
        new Request(
          "https://wrong.example/api/mcp-oauth/authorize?redirect_uri=https://evil.example",
        ),
      );
      assert.equal(wrongOrigin.status, 400);
      assert.equal(wrongOrigin.headers.get("location"), null);
      const wrongType = await tokenRoute.POST(
        new Request(site + "/api/mcp-oauth/token", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      assert.equal(wrongType.status, 415);
      assert.match(wrongType.headers.get("cache-control")!, /no-store/);
    },
  );
  await t.test(
    "DCR and authorization retain exact registered redirect boundaries",
    async () => {
      for (const uri of [
        "https://claude.ai/api/mcp/auth_callback?next=evil",
        "https://claude.ai/api/mcp/auth_callback/",
        "https://claude.ai:443/api/mcp/auth_callback",
        "https://claude.ai.evil.example/api/mcp/auth_callback",
        "https://chatgpt.com/connector_platform_oauth_redirect?next=evil",
        "https://chatgpt.com/connector_platform_oauth_redirect/",
        "https://chatgpt.com:443/connector_platform_oauth_redirect",
        "https://chatgpt.com.evil.example/connector_platform_oauth_redirect",
        "https://chatgpt.com/connector/oauth/some-callback-id",
      ]) {
        await assert.rejects(
          registerWorkspaceMcpOAuthClient({ redirect_uris: [uri] }),
          { error: "invalid_client_metadata" },
        );
      }
      // An otherwise supported callback is still invalid for a client that
      // registered different bytes. The callback allowlist never replaces DCR.
      await assert.rejects(
        begin({
          redirect_uri:
            redirect === "https://claude.ai/api/mcp/auth_callback"
              ? "http://127.0.0.1:45678/callback"
              : "https://claude.ai/api/mcp/auth_callback",
        }),
        { error: "invalid_client" },
      );
    },
  );
  await t.test(
    "cross-site browser navigation lands on a script-free same-origin handoff before explicit consent",
    async () => {
      const authorization =
        await import("../../app/api/mcp-oauth/authorize/route.ts");
      const { proxy } = await import("../../proxy.ts");
      const { NextRequest } = await import("next/server.js");
      const pending = await begin({
        state: 'native-state"><script>bad</script>&',
      });
      const query = new URLSearchParams(pending.query);
      query.delete("request_id");
      const url = site + "/api/mcp-oauth/authorize?" + query;
      const headers = {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      };
      const request = new Request(url, { headers });
      const response = await authorization.GET(request);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("location"), null);
      assert.equal(response.headers.get("set-cookie"), null);
      assert.equal(
        response.headers.get("content-type"),
        "text/html; charset=utf-8",
      );
      assert.match(response.headers.get("cache-control")!, /no-store/);
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      const csp =
        "default-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'";
      assert.equal(response.headers.get("content-security-policy"), csp);
      const proxyResponse = await proxy(new NextRequest(url, { headers }));
      assert.equal(proxyResponse.headers.get("content-security-policy"), csp);
      assert.equal(proxyResponse.headers.get("referrer-policy"), "no-referrer");
      const html = await response.text();
      assert.match(html, /Continue to SignuDoc<\/a>/);
      assert.doesNotMatch(html, /<script\b|http-equiv|<form\b|sdoc_mcp_/i);
      const encodedHref = /<a href="([^"]+)">/.exec(html)?.[1];
      assert.ok(encodedHref);
      assert.match(encodedHref, /&amp;/);
      const destination = new URL(encodedHref.replaceAll("&amp;", "&"), site);
      assert.equal(destination.origin, site);
      assert.equal(destination.pathname, "/workspace/agent-consent");
      const handoff = {
        ...pending,
        query: destination.searchParams.toString(),
        requestId: destination.searchParams.get("request_id")!,
      };
      const read = await readWorkspaceMcpOAuthRequest(handoff.query);
      assert.equal(read.state, pending.state);
      assert.equal(read.redirectUri, redirect);
      assert.deepEqual(read.scopes, ["workspace:read", "agreements:prepare"]);
      const {
        rows: [stored],
      } = await db.query(
        "select decided_at, code_hash, session_id from dual_workspace_mcp_oauth_requests where id=$1",
        [handoff.requestId],
      );
      assert.deepEqual(stored, {
        decided_at: null,
        code_hash: null,
        session_id: null,
      });
      const approved = await decide(handoff);
      const token = await redeemWorkspaceMcpOAuth(
        tokenParams(handoff, approved.redirectUrl),
      );
      assert.equal(token.scope, "workspace:read");
      assert.equal(
        (
          await authorizeWorkspaceMcp(
            agent(token.access_token),
            "workspace:read",
          )
        ).presence.workspace.id,
        sender.id,
      );

      // Existing same-origin navigation and non-navigation requests still redirect.
      for (const headers of [
        {
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
        {
          "sec-fetch-site": "cross-site",
          "sec-fetch-mode": "cors",
          "sec-fetch-dest": "empty",
        },
        {
          "sec-fetch-site": "cross-site",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "iframe",
        },
      ]) {
        const unchanged = await authorization.GET(
          new Request(url, { headers }),
        );
        assert.equal(unchanged.status, 302);
        assert.equal(
          new URL(unchanged.headers.get("location")!).pathname,
          "/workspace/agent-consent",
        );
      }
      const invalid = new URL(url);
      invalid.searchParams.set("redirect_uri", "https://evil.example/callback");
      const rejected = await authorization.GET(
        new Request(invalid, { headers: request.headers }),
      );
      assert.equal(rejected.status, 400);
      assert.equal(rejected.headers.get("location"), null);
      assert.equal(rejected.headers.get("content-type"), "application/json");
    },
  );
  await t.test(
    "the real HTTP routes complete registration, consent and token exchange without exposing a browser token",
    async () => {
      const registration =
        await import("../../app/api/mcp-oauth/register/route.ts");
      const authorization =
        await import("../../app/api/mcp-oauth/authorize/route.ts");
      const consentRoute =
        await import("../../app/api/mcp-oauth/consent/route.ts");
      const tokenRoute = await import("../../app/api/mcp-oauth/token/route.ts");
      const registrationResponse = await registration.POST(
        new Request(site + "/api/mcp-oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Fixture native app",
            redirect_uris: [redirect],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
        }),
      );
      assert.equal(registrationResponse.status, 201);
      const registered = await registrationResponse.json();
      clients.push(registered.client_id);
      assert.deepEqual(registered.grant_types, ["authorization_code"]);
      const verifier = randomBytes(32).toString("base64url");
      const query = new URLSearchParams({
        response_type: "code",
        client_id: registered.client_id,
        redirect_uri: redirect,
        resource,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
        state: "native-state",
      });
      if (
        redirect === "https://chatgpt.com/connector_platform_oauth_redirect"
      ) {
        query.set("ui_locales", "en-US");
      }
      const start = await authorization.GET(
        new Request(site + "/api/mcp-oauth/authorize?" + query),
      );
      assert.equal(start.status, 302);
      assert.equal(start.headers.get("referrer-policy"), "no-referrer");
      const pendingQuery = new URL(
        start.headers.get("location")!,
      ).searchParams.toString();
      const approved = await consentRoute.POST(
        new Request(site + "/api/mcp-oauth/consent", {
          method: "POST",
          headers: {
            origin: site,
            cookie: `${cookieName}=${sender.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            query: pendingQuery,
            expectedWorkspace: sender.id,
            approve: true,
            minutes: 15,
          }),
        }),
      );
      assert.equal(approved.status, 200);
      const decision = await approved.json();
      assert.deepEqual(Object.keys(decision).sort(), ["redirectUrl", "scopes"]);
      const callback = new URL(decision.redirectUrl);
      assert.equal(callback.origin + callback.pathname, redirect);
      assert.equal(callback.searchParams.get("state"), "native-state");
      assert.equal(callback.searchParams.get("iss"), site);
      assert.deepEqual([...callback.searchParams.keys()].sort(), [
        "code",
        "iss",
        "state",
      ]);
      assert.equal(callback.searchParams.has("access_token"), false);
      const result = await tokenRoute.POST(
        new Request(site + "/api/mcp-oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: registered.client_id,
            redirect_uri: redirect,
            resource,
            code: new URL(decision.redirectUrl).searchParams.get("code")!,
            code_verifier: verifier,
          }),
        }),
      );
      assert.equal(result.status, 200);
      const token = await result.json();
      assert.equal(token.token_type, "Bearer");
      assert.equal(token.scope, "workspace:read");
      assert.equal(token.refresh_token, undefined);
      assert.equal(
        (
          await authorizeWorkspaceMcp(
            agent(token.access_token),
            "workspace:read",
          )
        ).presence.workspace.id,
        sender.id,
      );
      await assert.rejects(
        registerWorkspaceMcpOAuthClient({
          redirect_uris: [redirect],
          grant_types: ["client_credentials"],
        }),
        { error: "invalid_client_metadata" },
      );
    },
  );
  await t.test(
    "owner sees the bound client and can deny once without issuing any grant",
    async () => {
      const pending = await begin();
      const read = await readWorkspaceMcpOAuthRequest(pending.query);
      assert.equal(read.clientName, "Fixture Codex");
      assert.equal(read.resource, resource);
      assert.equal(read.redirectUri, redirect);
      assert.equal(read.requestId, pending.requestId);
      const denied = await decide(pending, false);
      const callback = new URL(denied.redirectUrl);
      assert.equal(callback.searchParams.get("state"), pending.state);
      assert.equal(callback.searchParams.get("error"), "access_denied");
      assert.equal(callback.searchParams.get("iss"), site);
      assert.deepEqual([...callback.searchParams.keys()].sort(), [
        "error",
        "iss",
        "state",
      ]);
      assert.equal(callback.searchParams.has("code"), false);
      await assert.rejects(decide(pending), /already decided/);
      const {
        rows: [stored],
      } = await db.query(
        "select code_hash,decided_at from dual_workspace_mcp_oauth_requests where id=$1",
        [pending.requestId],
      );
      assert.equal(stored.code_hash, null);
      assert.equal(stored.decided_at, now);
    },
  );
  await t.test(
    "tampering, scope escalation, cross-workspace or cross-site consent fail closed",
    async () => {
      const pending = await begin();
      const tampered = new URLSearchParams(pending.query);
      tampered.set("state", "different");
      await assert.rejects(
        readWorkspaceMcpOAuthRequest(tampered.toString()),
        /already decided/,
      );
      await assert.rejects(
        decide(pending, true, sender, {
          scopes: ["workspace:read", "workspace:operate"],
        }),
        { error: "invalid_scope" },
      );
      await assert.rejects(
        decide(pending, true, sender, { expectedWorkspace: "wrong" }),
        { status: 409 },
      );
      const presence = await senderPresence(context, sender.token);
      await assert.rejects(
        consentWorkspaceMcpOAuth(
          new Request(site + "/api/mcp-oauth/consent", {
            method: "POST",
            headers: {
              origin: "https://evil.example",
              cookie: `${cookieName}=${sender.token}`,
            },
          }),
          context,
          presence,
          {},
        ),
        { status: 403 },
      );
      const route = await import("../../app/api/mcp-oauth/consent/route.ts");
      const response = await route.POST(
        new Request(site + "/api/mcp-oauth/consent", {
          method: "POST",
          headers: { origin: site, "content-type": "application/json" },
          body: JSON.stringify({
            query: pending.query,
            expectedWorkspace: sender.id,
            approve: true,
            minutes: 15,
          }),
        }),
      );
      assert.equal(response.status, 401);
    },
  );
  await t.test(
    "PKCE, client, redirect, resource and network must all match before atomic single redemption",
    async () => {
      const pending = await begin();
      const decision = await decide(pending, true, sender, {
        scopes: ["workspace:read", "agreements:prepare"],
      });
      assert.deepEqual(decision.scopes, [
        "workspace:read",
        "agreements:prepare",
      ]);
      assert.equal("token" in decision, false);
      const args = tokenParams(pending, decision.redirectUrl);
      for (const patch of [
        { code_verifier: randomBytes(32).toString("base64url") },
        { client_id: (await register()).client_id },
        { redirect_uri: "http://127.0.0.1:45679/callback" },
        { resource: site + "/api/mcp" },
      ] as Record<string, string>[])
        await assert.rejects(
          redeemWorkspaceMcpOAuth(
            new URLSearchParams({ ...Object.fromEntries(args), ...patch }),
          ),
          { error: "invalid_grant" },
        );
      await db.query(
        "update dual_workspace_mcp_oauth_requests set network='mainnet' where id=$1",
        [pending.requestId],
      );
      await assert.rejects(redeemWorkspaceMcpOAuth(args), {
        error: "invalid_grant",
      });
      await db.query(
        "update dual_workspace_mcp_oauth_requests set network='sandbox' where id=$1",
        [pending.requestId],
      );
      const races = await Promise.allSettled([
        redeemWorkspaceMcpOAuth(args),
        redeemWorkspaceMcpOAuth(args),
      ]);
      assert.equal(
        races.filter((result) => result.status === "fulfilled").length,
        1,
      );
      const success = races.find((result) => result.status === "fulfilled")!;
      assert.equal(success.status, "fulfilled");
      const token = success.value;
      assert.equal(token.scope, "workspace:read agreements:prepare");
      assert.equal("refresh_token" in token, false);
      const {
        rows: [stored],
      } = await db.query(
        "select * from dual_workspace_mcp_oauth_requests where id=$1",
        [pending.requestId],
      );
      assert.equal(stored.code_hash, hashOpaqueToken(args.get("code")!));
      assert.equal(JSON.stringify(stored).includes(args.get("code")!), false);
      const {
        rows: [grant],
      } = await db.query(
        "select * from dual_workspace_mcp_grants where token_hash=$1",
        [hashOpaqueToken(token.access_token)],
      );
      assert.equal(grant.audience_path, "/api/mcp/connect");
      assert.equal(grant.session_id, sessionIdFor(sender.token));
      assert.equal(JSON.stringify(grant).includes(token.access_token), false);
      assert.equal(
        (
          await authorizeWorkspaceMcp(
            agent(token.access_token),
            "workspace:read",
          )
        ).presence.workspace.id,
        sender.id,
      );
      await assert.rejects(
        authorizeWorkspaceMcp(
          agent(token.access_token, "/api/mcp"),
          "workspace:read",
        ),
        { status: 401 },
      );
      await assert.rejects(
        authorizeWorkspaceMcp(agent(token.access_token), "workspace:operate"),
        { status: 403 },
      );
      const presence = await senderPresence(context, sender.token);
      const request = new Request(site + "/api/workspace/agent-access", {
        method: "POST",
        headers: { origin: site, cookie: `${cookieName}=${sender.token}` },
      });
      await manageWorkspaceMcpGrant(request, context, presence, {
        action: "revoke",
        expectedWorkspace: sender.id,
        id: grant.id,
      });
      await assert.rejects(
        authorizeWorkspaceMcp(agent(token.access_token), "workspace:read"),
        { status: 401 },
      );
      const legacy = await manageWorkspaceMcpGrant(request, context, presence, {
        action: "create",
        expectedWorkspace: sender.id,
        id: randomUUID(),
        name: "Legacy fixture",
        minutes: 15,
        scopes: ["workspace:read"],
      });
      assert.ok("token" in legacy && legacy.token);
      await assert.rejects(
        authorizeWorkspaceMcp(agent(legacy.token), "workspace:read"),
        { status: 401 },
      );
    },
  );
  if (redirect === "https://chatgpt.com/connector_platform_oauth_redirect") {
    await t.test("one paired approval reconnects an installed ChatGPT app with cached scopes", async (sub) => {
      const previous = process.env.SIGNUDOC_APP;
      process.env.SIGNUDOC_APP = "agents";
      sub.after(() => {
        if (previous === undefined) delete process.env.SIGNUDOC_APP;
        else process.env.SIGNUDOC_APP = previous;
      });

      const claudeCallback = "https://claude.ai/api/mcp/auth_callback";
      const claude = await register(claudeCallback);
      const cachedScopes = [
        "workspace:read",
        "quotes:supply",
        "jobs:review",
        "workspace:operate",
        "jobs:dispatch",
      ] as const;
      const buyer = await begin({ scope: cachedScopes.join(" ") });
      const reviewer = await begin({
        client_id: claude.client_id,
        redirect_uri: claudeCallback,
        scope: "jobs:flow-reviewer",
      });
      const flowRoute = await import("../../app/api/mcp-oauth/consent/flow/route.ts");
      async function flow(body: Record<string, unknown>, who = sender) {
        const response = await flowRoute.POST(
          new Request(site + "/api/mcp-oauth/consent/flow", {
            method: "POST",
            headers: {
              origin: site,
              cookie: `${cookieName}=${who.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ...body, expectedWorkspace: who.id }),
          }),
        );
        assert.match(response.headers.get("cache-control") ?? "", /no-store/);
        return { status: response.status, data: await response.json() };
      }
      function approve(own: typeof buyer, counterpart: typeof buyer) {
        return flow({ action: "approve", query: own.query, counterpartRequestId: counterpart.requestId });
      }

      const standard = await begin({ scope: cachedScopes.join(" ") });
      const standardDecision = await decide(standard);
      const standardToken = await redeemWorkspaceMcpOAuth(
        tokenParams(standard, standardDecision.redirectUrl),
      );
      assert.equal(standardToken.scope, "workspace:read");
      assert.equal(
        (await authorizeWorkspaceMcp(agent(standardToken.access_token), "workspace:read")).grant.hostedReviewFlowId,
        null,
      );

      const wrongScopes = await begin({ scope: "workspace:read workspace:operate" });
      const wrongPlatform = await begin({
        client_id: claude.client_id,
        redirect_uri: claudeCallback,
        scope: cachedScopes.join(" "),
      });
      for (const request of [wrongScopes, wrongPlatform]) {
        assert.equal((await readWorkspaceMcpOAuthRequest(request.query)).hostedReviewFlowScope, null);
        assert.equal((await flow({ action: "stage", query: request.query })).status, 400);
      }
      const otherChatGpt = await register();
      const tamperedClient = new URLSearchParams(buyer.query);
      tamperedClient.set("client_id", otherChatGpt.client_id);
      assert.equal((await flow({ action: "stage", query: tamperedClient.toString() })).status, 400);
      assert.equal((await readWorkspaceMcpOAuthRequest(buyer.query)).hostedReviewFlowScope, "jobs:flow-buyer");
      await assert.rejects(
        decide(buyer, true, sender, { scopes: ["workspace:read", "jobs:flow-buyer"] }),
        { error: "invalid_scope" },
      );
      assert.deepEqual((await flow({ action: "status", query: buyer.query })).data, { status: "unprepared" });
      assert.deepEqual((await flow({ action: "stage", query: buyer.query })).data, { status: "prepared", counterparts: [] });
      await assert.rejects(decide(buyer), /expired or was already decided/);
      assert.equal((await approve(buyer, reviewer)).status, 400);

      const stranger = await owner();
      assert.equal((await flow({ action: "status", query: buyer.query }, stranger)).status, 400);
      assert.equal((await flow({ action: "stage", query: buyer.query }, stranger)).status, 400);
      const otherReview = await begin({
        client_id: claude.client_id,
        redirect_uri: claudeCallback,
        scope: "jobs:flow-reviewer",
      });
      assert.equal((await flow({ action: "stage", query: otherReview.query }, stranger)).status, 200);
      assert.deepEqual((await flow({ action: "status", query: buyer.query })).data, { status: "prepared", counterparts: [] });
      assert.equal((await approve(buyer, otherReview)).status, 400);

      const prepared = await flow({ action: "stage", query: reviewer.query });
      assert.equal(prepared.data.counterparts[0].requestId, buyer.requestId);
      const unpreparedBuyer = await begin({ scope: cachedScopes.join(" ") });
      assert.equal((await approve(unpreparedBuyer, reviewer)).status, 400);
      assert.equal((await approve(reviewer, unpreparedBuyer)).status, 400);
      const awaiting = await db.query(
        "select decided_at,hosted_review_flow_id,code_hash from dual_workspace_mcp_oauth_requests where id=any($1::uuid[])",
        [[buyer.requestId, reviewer.requestId, otherReview.requestId]],
      );
      assert.equal(awaiting.rowCount, 3);
      for (const row of awaiting.rows) {
        assert.deepEqual(row, { decided_at: null, hosted_review_flow_id: null, code_hash: null });
      }

      await db.query("update dual_workspace_mcp_oauth_clients set revoked_at=$2 where id=$1", [claude.client_id, now]);
      assert.equal((await approve(buyer, reviewer)).status, 400);
      assert.equal((await flow({ action: "status", query: reviewer.query })).status, 400);
      await db.query("update dual_workspace_mcp_oauth_clients set revoked_at=null where id=$1", [claude.client_id]);
      await db.query("update dual_workspace_mcp_oauth_requests set expires_at=$2 where id=$1", [reviewer.requestId, now]);
      assert.equal((await flow({ action: "stage", query: reviewer.query })).status, 400);
      assert.equal((await approve(buyer, reviewer)).status, 400);
      await db.query("update dual_workspace_mcp_oauth_requests set expires_at=$2 where id=$1", [reviewer.requestId, now + 60_000]);

      const approved = await Promise.all([approve(buyer, reviewer), approve(reviewer, buyer)]);
      for (const response of approved) {
        assert.equal(response.status, 200, JSON.stringify(response.data));
        assert.equal(response.data.status, "approved");
      }
      const buyerRedirect = new URL(approved[0].data.redirectUrl);
      const reviewerRedirect = new URL(approved[1].data.redirectUrl);
      assert.equal(buyerRedirect.origin + buyerRedirect.pathname, redirect);
      assert.equal(reviewerRedirect.origin + reviewerRedirect.pathname, claudeCallback);
      assert.equal(buyerRedirect.searchParams.get("iss"), site);
      assert.equal(reviewerRedirect.searchParams.get("iss"), site);
      assert.equal(buyerRedirect.searchParams.get("state"), buyer.state);
      assert.equal(reviewerRedirect.searchParams.get("state"), reviewer.state);
      assert.notEqual(buyerRedirect.searchParams.get("code"), reviewerRedirect.searchParams.get("code"));
      assert.equal((await flow({ action: "status", query: buyer.query })).data.redirectUrl, buyerRedirect.href);
      assert.equal((await flow({ action: "status", query: reviewer.query })).data.redirectUrl, reviewerRedirect.href);
      assert.equal((await readWorkspaceMcpOAuthRequest(buyer.query)).requestId, buyer.requestId);

      const grantsBeforeRedeem = await db.query(
        "select count(*)::int as count from dual_workspace_mcp_grants where hosted_review_flow_id is not null and workspace_id=$1",
        [sender.id],
      );
      assert.equal(grantsBeforeRedeem.rows[0].count, 0);

      const buyerParams = tokenParams(buyer, buyerRedirect.href);
      const reviewerParams = tokenParams(reviewer, reviewerRedirect.href, {
        client_id: claude.client_id,
        redirect_uri: claudeCallback,
      });
      await db.query("update dual_workspace_mcp_oauth_requests set code_expires_at=$2 where id=$1", [reviewer.requestId, now]);
      assert.equal((await flow({ action: "status", query: reviewer.query })).status, 400);
      await assert.rejects(redeemWorkspaceMcpOAuth(reviewerParams), { error: "invalid_grant" });
      await db.query("update dual_workspace_mcp_oauth_requests set code_expires_at=$2 where id=$1", [reviewer.requestId, now + 1_000]);
      await db.query("update dual_workspace_mcp_oauth_clients set revoked_at=$2 where id=$1", [claude.client_id, now]);
      assert.equal((await flow({ action: "status", query: reviewer.query })).status, 400);
      await assert.rejects(redeemWorkspaceMcpOAuth(reviewerParams), { error: "invalid_grant" });
      await db.query("update dual_workspace_mcp_oauth_clients set revoked_at=null where id=$1", [claude.client_id]);

      const wrongVerifier = new URLSearchParams(buyerParams);
      wrongVerifier.set("code_verifier", reviewer.verifier);
      await assert.rejects(redeemWorkspaceMcpOAuth(wrongVerifier), { error: "invalid_grant" });
      const wrongClient = new URLSearchParams(buyerParams);
      wrongClient.set("client_id", otherChatGpt.client_id);
      await assert.rejects(redeemWorkspaceMcpOAuth(wrongClient), { error: "invalid_grant" });
      const [buyerToken, reviewerToken] = await Promise.all([
        redeemWorkspaceMcpOAuth(buyerParams),
        redeemWorkspaceMcpOAuth(reviewerParams),
      ]);
      assert.equal(buyerToken.scope, "jobs:flow-buyer");
      assert.equal(reviewerToken.scope, "jobs:flow-reviewer");
      for (const scope of [...cachedScopes, "jobs:flow-reviewer"] as const) {
        await assert.rejects(
          authorizeWorkspaceMcp(agent(buyerToken.access_token), scope),
          { status: 403 },
        );
      }
      const original = await authorizeWorkspaceMcp(agent(standardToken.access_token), "workspace:read");
      assert.deepEqual(original.grant.scopes, ["workspace:read"]);
      assert.equal(original.grant.hostedReviewFlowId, null);
      await assert.rejects(redeemWorkspaceMcpOAuth(buyerParams), { error: "invalid_grant" });

      const grants = await db.query(
        "select token_hash,hosted_review_flow_id,scopes,expires_at from dual_workspace_mcp_grants where token_hash=any($1::text[]) order by scopes",
        [[hashOpaqueToken(buyerToken.access_token), hashOpaqueToken(reviewerToken.access_token)]],
      );
      assert.equal(grants.rowCount, 2);
      assert.deepEqual(grants.rows.map((row) => row.scopes), [["jobs:flow-buyer"], ["jobs:flow-reviewer"]]);
      assert.ok(grants.rows[0].hosted_review_flow_id);
      assert.equal(grants.rows[0].hosted_review_flow_id, grants.rows[1].hosted_review_flow_id);
      assert.equal(grants.rows[0].expires_at, now + 15 * 60_000);
      assert.equal(grants.rows[0].expires_at, grants.rows[1].expires_at);
      const approvedRows = await db.query(
        "select id,hosted_review_flow_id,code_hash from dual_workspace_mcp_oauth_requests where id=any($1::uuid[])",
        [[buyer.requestId, reviewer.requestId, otherReview.requestId]],
      );
      for (const row of approvedRows.rows) {
        const link = row.id === buyer.requestId ? buyerRedirect : reviewerRedirect;
        if (row.id === otherReview.requestId) {
          assert.equal(row.hosted_review_flow_id, null);
          assert.equal(row.code_hash, null);
        } else {
          assert.equal(row.hosted_review_flow_id, grants.rows[0].hosted_review_flow_id);
          assert.equal(row.code_hash, hashOpaqueToken(link.searchParams.get("code")!));
        }
      }
    });
  }
  await t.test(
    "concurrent consent decisions yield just one authorization code",
    async () => {
      const pending = await begin();
      const results = await Promise.allSettled([
        decide(pending),
        decide(pending),
      ]);
      assert.equal(
        results.filter((result) => result.status === "fulfilled").length,
        1,
      );
    },
  );
  await t.test(
    "expired requests, expired codes, revoked clients and signed-out owners cannot redeem",
    async () => {
      const expired = await begin();
      await db.query(
        "update dual_workspace_mcp_oauth_requests set expires_at=$2 where id=$1",
        [expired.requestId, now],
      );
      await assert.rejects(decide(expired), /expired/);
      const code = await begin();
      const decision = await decide(code);
      await db.query(
        "update dual_workspace_mcp_oauth_requests set code_expires_at=$2 where id=$1",
        [code.requestId, now],
      );
      await assert.rejects(
        redeemWorkspaceMcpOAuth(tokenParams(code, decision.redirectUrl)),
        { error: "invalid_grant" },
      );
      const revoked = await begin();
      const approved = await decide(revoked);
      await db.query(
        "update dual_workspace_mcp_oauth_clients set revoked_at=$2 where id=$1",
        [client.client_id, now],
      );
      await assert.rejects(
        redeemWorkspaceMcpOAuth(tokenParams(revoked, approved.redirectUrl)),
        { error: "invalid_grant" },
      );
      await db.query(
        "update dual_workspace_mcp_oauth_clients set revoked_at=null where id=$1",
        [client.client_id],
      );
      const signedOut = await owner();
      const pending = await begin();
      const accepted = await decide(pending, true, signedOut);
      await signOut(workspace, signedOut.token);
      await assert.rejects(
        redeemWorkspaceMcpOAuth(tokenParams(pending, accepted.redirectUrl)),
        { error: "invalid_grant" },
      );
    },
  );
  await t.test(
    "logout during owner verification closes the atomic issuance window",
    async () => {
      const raceOwner = await owner();
      const pending = await begin();
      const decision = await decide(pending, true, raceOwner);
      let loggedOut = false;
      replaceTenantSeamsForTests({
        ...seams,
        fetch: async (input, init) => {
          const response = await peer.fetch(input, init);
          if (
            !loggedOut &&
            new Request(input, init).url.endsWith("/wallets/me")
          ) {
            loggedOut = true;
            await signOut(workspace, raceOwner.token);
          }
          return response;
        },
      });
      try {
        await assert.rejects(
          redeemWorkspaceMcpOAuth(tokenParams(pending, decision.redirectUrl)),
          { error: "invalid_grant" },
        );
        assert.ok(loggedOut);
      } finally {
        replaceTenantSeamsForTests(seams);
      }
    },
  );
  await t.test("a reviewer grant stays separate from buyer operations and buyer reads", async () => {
    const previousApp = process.env.SIGNUDOC_APP;
    process.env.SIGNUDOC_APP = "agents";
    try {
      const pending = await begin({ scope: "workspace:read jobs:review jobs:dispatch workspace:operate" });
      await assert.rejects(
        decide(pending, true, sender, { scopes: ["workspace:read", "jobs:review", "jobs:dispatch"] }),
        { error: "invalid_scope" },
      );
      await assert.rejects(
        decide(pending, true, sender, { scopes: ["workspace:read", "jobs:review", "workspace:operate"] }),
        { error: "invalid_scope" },
      );
      const decision = await decide(pending, true, sender, { scopes: ["workspace:read", "jobs:review"] });
      const token = await redeemWorkspaceMcpOAuth(tokenParams(pending, decision.redirectUrl));
      const request = agent(token.access_token);
      const reviewer = await authorizeWorkspaceMcp(request, "jobs:review");
      assert.deepEqual(reviewer.grant.scopes, ["workspace:read", "jobs:review"]);
      await assert.rejects(authorizeWorkspaceMcp(request, "workspace:read"), { status: 403 });
      await assert.rejects(authorizeWorkspaceMcp(request, "jobs:dispatch"), { status: 403 });
      const identity = await authorizeWorkspaceMcp(request, "workspace:read", { connectionIdentity: true });
      assert.equal(identity.presence.workspace.id, sender.id);
    } finally {
      if (previousApp === undefined) delete process.env.SIGNUDOC_APP;
      else process.env.SIGNUDOC_APP = previousApp;
    }
  });

  await t.test("receipt consent is pinned to one published review and cannot act as workspace read", async () => {
    const previousApp = process.env.SIGNUDOC_APP;
    process.env.SIGNUDOC_APP = "agents";
    try {
      const presence = await senderPresence(context, sender.token);
      const { id: workspaceId, organizationId, walletId: ownerWalletId } = presence.workspace;
      const grantFor = async (scope: "jobs:dispatch" | "jobs:review") => {
        const pending = await begin({ scope: "workspace:read " + scope });
        const consent = await decide(pending, true, sender, { scopes: ["workspace:read", scope] });
        const token = await redeemWorkspaceMcpOAuth(tokenParams(pending, consent.redirectUrl));
        const { grant } = await authorizeWorkspaceMcp(agent(token.access_token), scope);
        return { grantId: grant.id, workspaceId, organizationId, ownerWalletId, origin: site };
      };
      const [buyer, reviewer] = [await grantFor("jobs:dispatch"), await grantFor("jobs:review")];
      const jobId = randomUUID(), deliveryId = randomUUID();
      await createHostedReviewerJob(context, buyer, {
        reviewerGrantId: reviewer.grantId,
        job: {
          jobId, title: "Check a test total", request: "Check the supplied total.",
          requesterName: "Test workspace", deliverable: "Checked total", deadline: "2099-01-01",
          criteria: ["Match the input total."],
          workflow: validateWorkflowDeclaration({
            definition: {
              id: "check-total", title: "Check total", version: 1,
              inputs: [{ name: "total", type: "number" }],
              outputs: [{ name: "checked_total", type: "number" }],
              assertions: [{ kind: "equals_input", input: "total", output: "checked_total" }],
            },
            inputs: { total: 20 },
          }),
        },
      });
      await claimHostedReviewerJob(context, reviewer, { jobId, requestId: randomUUID() });
      const delivered = await submitHostedReviewerDelivery(context, reviewer, {
        jobId, requestId: deliveryId, expectedVersion: 1, outputs: { checked_total: 20 },
      });
      await buyerPrivateJob(context, workspaceId, jobId, {
        requestId: randomUUID(), expectedVersion: 2, operation: "accept_delivery",
        body: { deliveryId, sha256: delivered.delivery.sha256 },
      }, async () => ({ workspaceName: "Test workspace", organizationId, ownerWalletId }));

      const pending = await begin({ scope: "jobs:receipt" });
      const receiptConsent = { scopes: ["jobs:receipt"], reviewerReceiptJobId: jobId };
      await assert.rejects(decide(pending), { error: "invalid_scope" });
      await assert.rejects(decide(pending, true, sender, { scopes: ["jobs:receipt"] }), { error: "invalid_request" });
      await assert.rejects(decide(pending, true, sender, receiptConsent), { error: "invalid_request" });
      await claimFaucet(workspace, sender.token, {
        amount: FAUCET_GRANT_BASE_UNITS, organizationId, confirm: true,
      });
      await recordWorkflowAcceptance({ context, presence, body: {} }, jobId);
      assert.deepEqual(await listReviewerReceiptChoices(workspaceId), [{ jobId, title: "Check a test total" }]);
      const outsider = await owner();
      await assert.rejects(decide(pending, true, outsider, receiptConsent), { error: "invalid_request" });
      const decision = await decide(pending, true, sender, receiptConsent);
      assert.deepEqual(decision.scopes, ["jobs:receipt"]);
      const params = tokenParams(pending, decision.redirectUrl);
      const token = await redeemWorkspaceMcpOAuth(params);
      assert.equal(token.scope, "jobs:receipt");
      const request = agent(token.access_token);
      assert.deepEqual(await preflightWorkspaceMcp(request), { receiptOnly: true });
      const { grant } = await authorizeWorkspaceMcp(request, "jobs:receipt");
      assert.equal(grant.reviewerReceiptJobId, jobId);
      for (const scope of ["workspace:read", "workspace:operate", "jobs:review", "jobs:dispatch"] as const)
        await assert.rejects(authorizeWorkspaceMcp(request, scope), { status: 403 });
      await assert.rejects(authorizeWorkspaceMcp(agent(token.access_token, "/api/mcp"), "jobs:receipt"), { status: 401 });

      const pendingAgain = await begin({ scope: "jobs:receipt" });
      const approved = await decide(pendingAgain, true, sender, receiptConsent);
      await db.query("update private_agent_jobs set workflow_review_revoked=true where job_id=$1", [jobId]);
      await assert.rejects(
        redeemWorkspaceMcpOAuth(tokenParams(pendingAgain, approved.redirectUrl)),
        { error: "invalid_grant" },
      );
    } finally {
      if (previousApp === undefined) delete process.env.SIGNUDOC_APP;
      else process.env.SIGNUDOC_APP = previousApp;
    }
  });

  await t.test(
    "grants stop at session expiry, idle timeout and logout; no refresh is accepted",
    async () => {
      const ownerA = await owner();
      const grant = await issue(ownerA, { minutes: 10080 });
      const {
        rows: [row],
      } = await db.query(
        "select expires_at from dual_workspace_mcp_grants where token_hash=$1",
        [hashOpaqueToken(grant.token.access_token)],
      );
      assert.equal(row.expires_at, now + SESSION_LIMITS.activeMs);
      await signOut(workspace, ownerA.token);
      await assert.rejects(
        authorizeWorkspaceMcp(
          agent(grant.token.access_token),
          "workspace:read",
        ),
        { status: 401 },
      );
      const idleOwner = await owner();
      const idle = await issue(idleOwner, { minutes: 10080 });
      now += SESSION_LIMITS.idleMs + 1;
      await assert.rejects(
        authorizeWorkspaceMcp(agent(idle.token.access_token), "workspace:read"),
        { status: 401 },
      );
      await assert.rejects(
        redeemWorkspaceMcpOAuth(
          new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: "any",
          }),
        ),
        { error: "invalid_request" },
      );
    },
  );
}

for (const [client, redirect] of [
  ["native agent", "http://127.0.0.1:45678/callback"],
  ["hosted Claude", "https://claude.ai/api/mcp/auth_callback"],
  ["hosted ChatGPT", "https://chatgpt.com/connector_platform_oauth_redirect"],
]) {
  test(`${client} OAuth requires explicit owner consent and binds single-use PKCE to the live session and resource`, (t) =>
    oauthBoundaries(t, redirect));
}
