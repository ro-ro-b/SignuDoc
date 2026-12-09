import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import {
  currentSignuDocApp,
  InvalidSignuDocApp,
  signuDocAppAllowsPath,
  signuDocAppHome,
  type SignuDocApp,
} from "./signudoc-app.ts";

const profiles = ["issuance", "agreements", "agents"] as const;
const id = "51ad12c9-6d51-4f55-875d-51fa2fb19494";
const sandboxAgentRoutes = [
  "/workspace/agent-reviews",
  "/workspace/agent-reviews/freight",
  "/workspace/agent-outcomes",
  "/workspace/receiving-desk",
  "/workspace/document-use",
  "/api/document-usage/file",
  "/api/workspace/agent-outcomes",
  "/api/workspace/receiving-desk",
  "/api/outcome-receiver",
  "/api/workspace/agent-workbench",
  "/api/workspace/agent-reviews",
];

test("blank configuration preserves the combined installation", () => {
  assert.equal(currentSignuDocApp(" "), null);
  for (const app of profiles) {
    assert.equal(currentSignuDocApp(app), app);
    assert.equal(signuDocAppHome(app), "/workspace");
  }
  assert.throws(() => currentSignuDocApp("issue"), InvalidSignuDocApp);
  assert.throws(() => currentSignuDocApp("AGREEMENTS"), InvalidSignuDocApp);
});

test("split apps expose their own workflow routes and shared sign-in", () => {
  const routes: Record<SignuDocApp, string[]> = {
    issuance: [
      "/workspace/issue",
      "/workspace/statements",
      "/verify/statement/index.html",
      "/.well-known/signudoc-issuer.json",
      "/api/verify/statement/doc_123/status",
      "/api/workspace/documents/doc_123/backup",
    ],
    agreements: [
      "/api/verify/installation-seal",
      "/workspace/agreements/" + id + "/fields",
      "/workspace/mainnet/review/" + id,
      "/workspace/jobs/" + id,
      "/api/workspace/progress/agreements/" + id,
      "/api/workspace/jobs/" + id + "/invoice",
      "/api/workspace/agent-draft-requests",
      "/embed/session/" + id,
      "/sign/guest-token",
      "/api/signing/guest-token/submit",
      "/download/file-token",
      "/api/download/file-token/renew",
    ],
    agents: [
      "/workspace/agent-jobs",
      "/workspace/agent-repeat/" + id,
      "/workspace/provider-console/operations",
      "/workspace/service-providers",
      "/agent-jobs/" + id,
      "/api/workspace/provider-console/clients/" + id,
      "/api/workspace/progress/jobs/" + id,
      "/api/private-agent-jobs/" + id + "/proof",
      "/.well-known/agent-card.json",
      "/api/a2a/extensions/private-jobs/v1",
      "/api/agent-jobs/mcp",
    ],
  };
  const shared = [
    "/",
    "/apps",
    "/docs",
    "/docs/read/verification",
    "/docs/files/SignuDoc-User-Guide.pdf",
    "/workspace",
    "/workspace/start",
    "/workspace/switch",
    "/workspace/agent-access",
    "/workspace/agent-consent",
    "/api/workspace/sign-in/connect",
    "/api/workspace/enterprise/callback",
    "/api/workspace/agent-access",
    "/api/mcp",
    "/api/mcp/connect",
    "/api/mcp-oauth/authorize",
    "/.well-known/oauth-protected-resource/api/mcp/connect",
    "/verify/tenant",
    "/verify/pqc/ml-dsa-65.mjs",
    "/api/dual-tenant/verify/holder",
  ];
  const combinedOnly = [
    "/api/internal/backup",
    "/api/internal/retention",
    "/api/internal/dual-tenant",
    "/api/internal/dual-tenant-kickoffs",
    "/api/internal/dual-hosted",
  ];
  for (const app of profiles) {
    for (const path of shared)
      assert.ok(signuDocAppAllowsPath(app, path), app + " " + path);
    for (const owner of profiles) {
      for (const path of routes[owner]) {
        assert.equal(
          signuDocAppAllowsPath(app, path),
          app === owner,
          app + " " + path,
        );
        assert.ok(signuDocAppAllowsPath(null, path), path);
      }
    }
    for (const path of [
      ...combinedOnly,
      "/workspace/future",
      "/api/future",
      "/api/workspace/sign-in-other",
    ]) {
      assert.ok(!signuDocAppAllowsPath(app, path), app + " " + path);
      assert.ok(signuDocAppAllowsPath(null, path), path);
    }
  }
});

test("the proxy denies wrong-app writes before dispatch and retains Mainnet policy", async (t) => {
  for (const name of [
    "SIGNUDOC_APP",
    "DUAL_WORKSPACE_NETWORK",
    "SIGNUDOC_MAINNET_PILOT_ORG_ID",
    "SIGNUDOC_MAINNET_PUBLIC_WORKSPACES",
    "SIGNUDOC_RECEIVER_DESK",
    "SETUP_TOKEN",
  ]) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const source = new URL("../", import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "next/server") return next("next/server.js", context);
      if (specifier.startsWith("@/"))
        return next(new URL(specifier.slice(2) + ".ts", source).href, context);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { proxy } = await import("../proxy.ts");
  const { NextRequest } = await import("next/server");
  async function request(
    path: string,
    init?: ConstructorParameters<typeof NextRequest>[1],
  ) {
    return proxy(new NextRequest("https://signudoc.example" + path, init));
  }

  process.env.DUAL_WORKSPACE_NETWORK = "sandbox";
  process.env.SIGNUDOC_APP = "issuance";
  assert.equal(
    (await request("/api/workspace/documents", { method: "POST" })).headers.get(
      "x-middleware-next",
    ),
    "1",
  );
  const denied = await request("/api/workspace/agreements", { method: "POST" });
  assert.equal(denied.status, 404);
  assert.equal(denied.headers.get("cache-control"), "no-store");
  assert.equal(denied.headers.get("x-content-type-options"), "nosniff");
  const wrongServerAction = await request(
    "/workspace/provider-console/operations",
    {
      method: "POST",
      headers: { "next-action": "fake-action" },
    },
  );
  assert.equal(wrongServerAction.status, 404);
  const toolPaths = {
    issuance: [
      "/workspace/issue",
      "/workspace/issue?new=1",
      "/workspace/issue?resume=1",
      "/workspace/proof-and-recovery",
    ],
    agreements: ["/workspace/costs", "/workspace/proof-and-recovery"],
    agents: ["/workspace/agent-access", "/workspace/document-use"],
  };
  const returnHeader = "x-middleware-request-x-signudoc-record-return";
  for (const app of profiles) {
    process.env.SIGNUDOC_APP = app;
    for (const path of toolPaths[app]) {
      assert.equal((await request(path)).headers.get(returnHeader), path);
    }
  }
  process.env.SIGNUDOC_APP = "issuance";
  assert.equal(
    (await request("/workspace/issue?token=secret")).headers.get(returnHeader),
    "/workspace/issue",
  );
  assert.equal((await request("/workspace/costs")).status, 404);
  process.env.SIGNUDOC_APP = "agents";
  process.env.SIGNUDOC_RECEIVER_DESK = "1";
  assert.equal((await request("/")).headers.get("location"), "https://signudoc.example/workspace/receiving-desk");
  assert.equal((await request("/api/workspace/agent-outcomes")).status,404);
  assert.equal((await request("/api/workspace/receiving-desk")).headers.get("x-middleware-next"),"1");
  assert.equal((await request("/api/outcome-receiver",{method:"POST"})).headers.get("x-middleware-next"),"1");
  delete process.env.SIGNUDOC_RECEIVER_DESK;
  assert.equal((await request("/agent-pilot?test-parameter=ignored")).status, 404);
  assert.equal((await request("/agent-pilot", { method: "POST" })).status, 404);
  assert.equal((await request("/agent-pilot/briefs")).status, 404);
  assert.equal((await request("/api/agent-briefs")).status, 404);
  assert.equal((await request("/api/agent-quotes/mcp")).status, 404);
  assert.equal(
    (
      await request("/workspace/provider-console/operations", {
        method: "POST",
        headers: { "next-action": "fake-action" },
      })
    ).headers.get("x-middleware-next"),
    "1",
  );
  const recordReturn = "/agent-jobs/" + id + "?progress=map";
  const currentRecord = await request(recordReturn, {
    headers: { "x-signudoc-record-return": "/workspace/agreements/" + id },
  });
  assert.equal(
    currentRecord.headers.get("x-middleware-request-x-signudoc-record-return"),
    recordReturn,
  );
  const unrelated = await request("/workspace", {
    headers: { "x-signudoc-record-return": recordReturn },
  });
  assert.equal(
    unrelated.headers.get("x-middleware-request-x-signudoc-record-return"),
    null,
  );

  process.env.DUAL_WORKSPACE_NETWORK = "mainnet";
  process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID = "example";
  delete process.env.SIGNUDOC_MAINNET_PUBLIC_WORKSPACES;
  assert.equal((await request("/workspace/document-use")).status, 404);
  assert.equal(
    (await request("/workspace/agent-access")).headers.get(returnHeader),
    "/workspace/agent-access",
  );
  process.env.SIGNUDOC_APP = "agreements";
  assert.equal((await request("/api/verify/installation-seal")).headers.get("x-middleware-next"), "1");
  assert.equal((await request("/api/verify/installation-seal/unknown")).status, 404);
  process.env.SIGNUDOC_APP = "agents";
  assert.equal(
    (await request("/api/workspace/signup", { method: "POST" })).status,
    403,
  );
  assert.equal((await request("/")).headers.get("x-middleware-next"), "1");
  for (const path of [
    "/workspace/service-providers",
    "/workspace/provider-console/operations",
    "/api/workspace/service-providers",
    "/api/workspace/provider-console/profile",
  ]) {
    assert.equal((await request(path)).status, 404, path);
  }
  process.env.SIGNUDOC_APP = "issuance";
  assert.equal(
    (await request("/workspace/issue?new=1")).headers.get(returnHeader),
    "/workspace/issue?new=1",
  );
  assert.equal(
    (await request("/api/workspace/documents", { method: "POST" })).headers.get("x-middleware-next"),
    "1",
  );
  const mainnetChecker = await request("/verify/statement/index.html");
  assert.equal(mainnetChecker.headers.get("x-middleware-next"), "1");
  const checkerPolicy = mainnetChecker.headers.get("content-security-policy") ?? "";
  assert.ok(checkerPolicy.includes("https://api.dual.network"));
  assert.ok(!checkerPolicy.includes("api-sandbox.dual.network"));
  assert.equal((await request("/verify/statement/samples/original.pdf")).status, 404);
  const document = "SDOC-1234567890ABCDEF1234";
  for (const suffix of ["", "/status"]) {
    const proof = await request("/api/verify/statement/" + document + suffix);
    assert.equal(proof.headers.get("x-middleware-next"), "1");
  }
  for (const suffix of ["/status", "/archive", "/backup"]) {
    const mutation = await request("/api/workspace/documents/" + document + suffix, { method: "POST" });
    assert.equal(mutation.status, 404);
  }
  assert.equal((await request("/api/verify/statement/WCD-1234567890ABCDEF1234")).status, 404);
  for (const file of ["bytes.js", "cms.js", "der.js", "pdf-seal.js", "seal-check.js"]) {
    assert.equal(
      (await request("/verify/dual/lib/" + file)).headers.get("x-middleware-next"),
      "1",
      file,
    );
  }
  assert.equal((await request("/verify/dual/index.html")).status, 404);

  process.env.SIGNUDOC_MAINNET_PUBLIC_WORKSPACES = "1";
  for (const app of ["issuance", "agreements", "agents"]) {
    process.env.SIGNUDOC_APP = app;
    for (const path of ["/api/workspace/signup", "/api/workspace/organization"]) {
      const response = await request(path, { method: "POST" });
      assert.equal(response.headers.get("x-middleware-next"), "1", `${app} ${path}`);
    }
  }
  process.env.SIGNUDOC_APP = "agreements";
  process.env.SETUP_TOKEN = "test-setup-token";
  assert.equal((await request("/api/setup", { method: "POST" })).status, 404);

  assert.equal(
    (await request("/verify/tenant")).headers.get("x-middleware-next"),
    "1",
  );
  assert.equal(
    (await request("/api/dual-tenant/verify/holder", { method: "POST" })).headers.get(
      "x-middleware-next",
    ),
    "1",
  );
  for (const app of profiles) {
    process.env.SIGNUDOC_APP = app;
    for (const network of ["sandbox", "mainnet", " Mainnet "]) {
      process.env.DUAL_WORKSPACE_NETWORK = network;
      for (const path of sandboxAgentRoutes) {
        for (const method of ["GET", "POST"]) {
          const result = await request(path, { method });
          if (app === "agents" && network === "sandbox") {
            assert.equal(result.headers.get("x-middleware-next"), "1", path);
          } else {
            assert.equal(result.status, 404, path);
            assert.equal(result.headers.get("cache-control"), "no-store", path);
          }
        }
      }
    }
  }
  process.env.SIGNUDOC_APP = "agents";
  for (const path of [
    "/workspace/agent-jobs",
    "/workspace/agent-access",
    "/workspace/agent-consent",
    "/agent-jobs/" + id,
    "/api/workspace/agent-jobs",
    "/api/workspace/agent-access",
    "/api/mcp",
    "/api/mcp/connect",
    "/api/mcp-oauth/authorize",
    "/api/private-agent-jobs/" + id,
    "/api/private-agent-jobs/" + id + "/seller",
    "/api/private-agent-jobs/" + id + "/proof",
  ]) {
    assert.equal((await request(path)).headers.get("x-middleware-next"), "1", path);
  }
  for (const app of profiles) {
    process.env.SIGNUDOC_APP = app;
    const quote = await request("/api/workspace/funding/card-quote", { method: "POST" });
    assert.equal(quote.headers.get("x-middleware-next"), "1", app);
    const topup = await request("/api/workspace/funding/card-quote/0123456789abcdef01234567");
    assert.equal(topup.headers.get("x-middleware-next"), "1", app);
    assert.equal((await request("/api/workspace/funding/card-quote/other")).status, 404, app);
  }
  for (const path of ["/api/workspace/funding/check", "/api/workspace/funding/claim"]) {
    assert.equal((await request(path, { method: "POST" })).status, 404, path);
  }
  process.env.DUAL_WORKSPACE_NETWORK = "mainnet";
  process.env.SIGNUDOC_APP = "misconfigured";
  assert.equal((await request("/")).status, 503);
  delete process.env.SIGNUDOC_APP;
  assert.equal(
    (await request("/")).headers.get("location"),
    "https://signudoc.example/workspace",
  );
  assert.equal(
    (await request("/api/workspace/progress/jobs/" + id)).headers.get(
      "x-middleware-next",
    ),
    "1",
  );
});

test("the work studio and freight reviews are private Sandbox Agents routes", () => {
  for (const route of sandboxAgentRoutes) {
    for (const app of profiles) {
      assert.equal(
        signuDocAppAllowsPath(app, route, "sandbox"),
        app === "agents",
      );
      assert.equal(signuDocAppAllowsPath(app, route, "mainnet"), false);
    }
  }
});

test("exact document use lookup is shared by the three Sandbox apps", () => {
  for (const app of profiles) {
    assert.equal(signuDocAppAllowsPath(app, "/api/document-usage", "sandbox"), true);
    assert.equal(signuDocAppAllowsPath(app, "/api/document-usage", "mainnet"), false);
    assert.equal(signuDocAppAllowsPath(app, "/api/document-usage/file", "sandbox"), app === "agents");
  }
});
