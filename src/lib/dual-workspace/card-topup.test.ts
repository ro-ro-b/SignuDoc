import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import {
  replaceDbPoolForTests,
  type DbExecutor,
  type DbPool,
} from "../db/connection.ts";
import { createCardTopupQuote, readCardTopup } from "./card-topup.ts";
import { callDual } from "./client.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "./config.ts";
import {
  deriveWorkspaceKey,
  newSessionToken,
  sealJson,
  sessionIdFor,
} from "./crypto.ts";
import {
  DUAL_IDENTITY_ORIGIN,
  DUAL_SANDBOX_ORIGIN,
  WorkspaceError,
  type WorkspaceNetwork,
} from "./protocol.ts";
import type { WorkspaceContext } from "./session.ts";

const NOW = Date.parse("2026-12-09T00:28:52.398Z");
const ORG = "6041c017b9c6e508f4563d02";
const OTHER = "6041c017b9c6e508f4563d03";
const WALLET = "owner-account";
const WORKSPACE = "workspace-id";
const ACCESS_TOKEN = "fake-dual-access-token";
const WORKSPACE_SECRET = "disposable-unit-test-secret-for-card-quote";
const REQUEST = { organizationId: ORG, usdAmountCents: 1000 };
const CHECKOUT =
  "https://checkout.stripe.com/g/pay/cs_live_FakeCheckout#opaque-test-fragment";
const PROVIDER_QUOTE = {
  id: "6041c017b9c6e508f4563d04",
  org_id: ORG,
  state: "quoted",
  usd_amount_cents: 1000,
  fee_usd_cents: 50,
  dual_amount_wei: "1054210526315789473684",
  checkout_url: CHECKOUT,
  expires_at: "2026-12-09T00:58:52.398183406Z",
  provider_internal: "unused-provider-field",
};

function harness(
  options: {
    accessOrganization?: string;
    accessToken?: string;
    accountId?: string;
    liveRole?: string;
    network?: WorkspaceNetwork;
    organizationId?: string;
    readback?: Record<string, unknown>;
    response?: () => Response;
    role?: "owner" | "member";
  } = {},
) {
  const key = deriveWorkspaceKey(`mainnet:dedicated:${WORKSPACE_SECRET}`);
  const token = newSessionToken();
  const sessionId = sessionIdFor(token);
  const accessToken = options.accessToken ?? ACCESS_TOKEN;
  const session = {
    access_expires_at: NOW + 600_000,
    access_org_id: options.accessOrganization ?? ORG,
    created_at: NOW,
    expires_at: NOW + 86_400_000,
    id: sessionId,
    key_id: key.keyId,
    last_seen_at: NOW,
    refresh_lease_id: null,
    refresh_lease_until: null,
    role: options.role ?? "owner",
    sealed: sealJson(
      key.key,
      {
        v: 1,
        accessToken,
        refreshToken: "fake-dual-refresh-token",
        email: "owner@example.test",
      },
      sessionId,
      "session-secrets",
    ),
    stage: "active",
    version: 1,
    wallet_id: options.role === "member" ? "member-account" : WALLET,
    workspace_id: WORKSPACE,
  };
  const workspace = {
    activated_at: NOW,
    created_at: NOW,
    dispatched_at: NOW,
    fqdn: "funding.example.test",
    id: WORKSPACE,
    last_problem: null,
    organization_id: ORG,
    organization_name: "Funding tests",
    status: "active",
    updated_at: NOW,
    wallet_id: WALLET,
  };
  const counts = new Map<string, number>();
  const database = {
    async query(statement: string, values: unknown[]) {
      if (statement.includes("insert into public.rate_limits")) {
        const [key, now, windowMs] = values as [string, number, number];
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        return { rows: [{ count, expires_at: now + windowMs }] };
      }
      if (statement.includes("delete from public.rate_limits"))
        return { rows: [] };
      if (
        statement.startsWith("select") &&
        statement.includes("from public.dual_workspace_sessions")
      ) {
        assert.equal(values[0], sessionId);
        return { rows: [session] };
      }
      if (
        statement.startsWith("select") &&
        statement.includes("from public.dual_workspaces")
      ) {
        assert.equal(values[0], WORKSPACE);
        return { rows: [workspace] };
      }
      assert.match(
        statement,
        /update public\.dual_workspace_sessions set last_seen_at/,
      );
      return { rows: [] };
    },
  } as DbExecutor;
  const bases = {
    identity: DUAL_IDENTITY_ORIGIN,
    network: options.network ?? "mainnet",
    sandbox: DUAL_SANDBOX_ORIGIN,
  };
  const sent: Request[] = [];
  const context: WorkspaceContext = {
    config: {
      ...key,
      bases,
      consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
      fqdnSuffix: "signudoc.test",
      secureCookies: true,
      standIn: false,
    },
    database,
    now: () => NOW,
    sleep: async () => undefined,
    transport: {
      bases,
      sleep: async () => undefined,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        sent.push(request);
        switch (new URL(request.url).pathname) {
          case "/wallets/me":
            return Response.json({
              account: { address: "0x" + "1".repeat(40) },
              activated: true,
              email_verified: true,
              disabled: false,
              id: options.accountId ?? WALLET,
            });
          case `/organizations/${ORG}`:
            return Response.json({
              id: options.organizationId ?? ORG,
              name: "Funding tests",
              owner_id: WALLET,
            });
          case `/organizations/${ORG}/myrole`:
            return Response.json({
              name: options.liveRole ?? "owner",
              permissions: [],
            });
          case `/organizations/${ORG}/topups`:
            return (
              options.response?.() ??
              Response.json(PROVIDER_QUOTE, { status: 201 })
            );
          case `/organizations/${ORG}/topups/${PROVIDER_QUOTE.id}`:
            return Response.json({ ...PROVIDER_QUOTE, ...options.readback });
          default:
            assert.fail("Unexpected provider request");
        }
      },
    },
  };
  return { context, sent, token };
}

function rejectsWith(promise: Promise<unknown>, code: string) {
  return assert.rejects(
    promise,
    (error) => error instanceof WorkspaceError && error.code === code,
  );
}

test("Mainnet owner receives the exact unpaid quote, with one scoped write to Dual", async () => {
  const { context, sent, token } = harness();
  assert.deepEqual(await createCardTopupQuote(context, token, REQUEST), {
    id: PROVIDER_QUOTE.id,
    organizationId: ORG,
    usdAmountCents: 1000,
    feeUsdCents: 50,
    dualAmountWei: PROVIDER_QUOTE.dual_amount_wei,
    checkoutUrl: CHECKOUT,
    expiresAt: Date.parse(PROVIDER_QUOTE.expires_at),
  });
  assert.equal(sent.length, 4);
  for (const request of sent.slice(0, 3)) assert.equal(request.method, "GET");
  const [request] = sent.slice(3);
  assert.equal(request?.method, "POST");
  assert.equal(
    request?.url,
    `${DUAL_IDENTITY_ORIGIN}/organizations/${ORG}/topups`,
  );
  assert.equal(request?.headers.get("authorization"), `Bearer ${ACCESS_TOKEN}`);
  assert.equal(request?.redirect, "manual");
  assert.deepEqual(await request?.json(), { usd_amount_cents: 1000 });
});

test("Sandbox rejects the service and transport operation, even though identity uses the Mainnet host", async () => {
  const { context, sent, token } = harness({ network: "sandbox" });
  await rejectsWith(createCardTopupQuote(context, token, REQUEST), "not_found");
  await rejectsWith(
    callDual(
      "createCardTopupQuote",
      {
        body: { usd_amount_cents: 1000 },
        credential: {
          kind: "access",
          organizationId: ORG,
          token: ACCESS_TOKEN,
        },
        params: { organizationId: ORG },
      },
      context.transport,
    ),
    "not_found",
  );
  assert.equal(sent.length, 0);
});

test("an anonymous session, member, wrong organization, and invalid amounts are refused before transport", async () => {
  const { context, sent, token } = harness();
  await rejectsWith(
    createCardTopupQuote(context, null, REQUEST),
    "session_required",
  );
  await rejectsWith(
    createCardTopupQuote(context, token, { ...REQUEST, organizationId: OTHER }),
    "organization_mismatch",
  );
  for (const usdAmountCents of [999, 100001, 1000.5, "1000"]) {
    await rejectsWith(
      createCardTopupQuote(context, token, { ...REQUEST, usdAmountCents }),
      "invalid_request",
    );
  }
  assert.equal(sent.length, 0);

  for (const options of [
    { role: "member" as const },
    { accessOrganization: OTHER },
    {
      accessToken: `test.${Buffer.from(JSON.stringify({ org_id: OTHER })).toString("base64url")}.test`,
    },
  ]) {
    const denied = harness(options);
    await rejectsWith(
      createCardTopupQuote(denied.context, denied.token, REQUEST),
      options.role ? "forbidden" : "credential_scope",
    );
    assert.equal(denied.sent.length, 0);
  }
});

test("live owner identity or organization drift blocks the quote POST", async () => {
  for (const options of [
    { liveRole: "member" },
    { accountId: "different-wallet" },
    { organizationId: OTHER },
  ]) {
    const { context, sent, token } = harness(options);
    await rejectsWith(
      createCardTopupQuote(context, token, REQUEST),
      "forbidden",
    );
    assert.equal(sent.length, 3);
    assert.ok(sent.every((request) => request.method === "GET"));
  }
});

test("an unconfirmed response is held without replay or provider content in errors", async () => {
  for (const response of [
    () => {
      throw new Error("private-provider-error");
    },
    () => new Response("private-provider-error", { status: 201 }),
    () => new Response(null, { status: 503 }),
    () => Response.redirect(CHECKOUT),
    () => Response.json(PROVIDER_QUOTE, { status: 200 }),
    ...[
      { id: "unrecognised" },
      { org_id: OTHER },
      { state: "settled" },
      { usd_amount_cents: 1200 },
      { fee_usd_cents: -1 },
      { dual_amount_wei: "0" },
      { expires_at: "2026-12-09T00:28:52.398Z" },
      { expires_at: "not a time" },
      { checkout_url: CHECKOUT.replace("https:", "http:") },
      { checkout_url: CHECKOUT.replace(".com/", ".com.evil.test/") },
      { checkout_url: CHECKOUT.replace(".com/", ".com:444/") },
      { checkout_url: CHECKOUT.replace("//", "//secret@") },
      { checkout_url: CHECKOUT.replace("cs_live_", "cs_test_") },
      { checkout_url: CHECKOUT.split("#")[0] },
    ].map(
      (patch) => () =>
        Response.json({ ...PROVIDER_QUOTE, ...patch }, { status: 201 }),
    ),
  ]) {
    const { context, sent, token } = harness({ response });
    await assert.rejects(
      createCardTopupQuote(context, token, REQUEST),
      (error) => {
        assert.ok(error instanceof WorkspaceError);
        assert.equal(error.code, "dual_uncertain");
        assert.match(error.message, /check payments in dual console/i);
        assert.doesNotMatch(
          error.message,
          /private-provider-error|stripe\.com|fake-dual/,
        );
        return true;
      },
    );
    assert.equal(sent.filter((request) => request.method === "POST").length, 1);
  }
});

test("top-up status reads the original exact organization and ID without another write", async () => {
  const { context, sent, token } = harness({
    readback: {
      when_paid: "2026-12-09T00:20:52.398183406Z",
      when_deposited: "2026-12-09T00:21:52.398183406Z",
      deposit_tx_hash: "provider-transaction-hash",
    },
  });
  const input = { id: PROVIDER_QUOTE.id, organizationId: ORG };
  assert.deepEqual(await readCardTopup(context, token, input), {
    ...input,
    usdAmountCents: 1000,
    state: "quoted",
    expiresAt: Date.parse(PROVIDER_QUOTE.expires_at),
    paidAt: Date.parse("2026-12-09T00:20:52.398Z"),
    depositedAt: Date.parse("2026-12-09T00:21:52.398Z"),
  });
  assert.equal(sent.length, 4);
  assert.ok(sent.every((request) => request.method === "GET"));
  const request = sent.at(-1);
  assert.equal(
    request?.url,
    `${DUAL_IDENTITY_ORIGIN}/organizations/${ORG}/topups/${input.id}`,
  );
  assert.equal(request?.headers.get("authorization"), `Bearer ${ACCESS_TOKEN}`);
  await rejectsWith(
    readCardTopup(context, token, { ...input, organizationId: OTHER }),
    "organization_mismatch",
  );
  await rejectsWith(
    readCardTopup(context, token, { ...input, id: "../anything" }),
    "invalid_request",
  );
  assert.equal(sent.length, 4);
});

test("an unbound status reply, unsafe state or malformed payment timestamp is refused", async () => {
  const input = { id: PROVIDER_QUOTE.id, organizationId: ORG };
  for (const [readback, code] of [
    [{ org_id: OTHER }, "readback_mismatch"],
    [{ id: OTHER }, "readback_mismatch"],
    [{ state: "unexpected state <>" }, "dual_unavailable"],
    [{ when_paid: "not a timestamp" }, "dual_unavailable"],
  ] as const) {
    const { context, sent, token } = harness({ readback });
    await rejectsWith(readCardTopup(context, token, input), code);
    assert.ok(sent.every((request) => request.method === "GET"));
  }
});

test("the HTTP route requires an owner cookie, same-origin JSON, and the session rate limit", async (t) => {
  const environment = {
    APP_URL: "https://funding.example.test",
    BETTER_AUTH_URL: undefined,
    DUAL_WORKSPACES: "1",
    DUAL_WORKSPACE_NETWORK: "mainnet",
    DUAL_WORKSPACE_SECRET: WORKSPACE_SECRET,
    DUAL_WORKSPACE_STAND_IN_URL: undefined,
    SIGNUDOC_MAINNET_PILOT_ORG_ID: ORG,
    SIGNUDOC_MAINNET_PUBLIC_WORKSPACES: undefined,
  };
  for (const [name, value] of Object.entries(environment)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  const src = new URL("../../", import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "next/server") return next("next/server.js", context);
      if (specifier.startsWith("@/"))
        return next(new URL(specifier.slice(2) + ".ts", src).href, context);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { POST } =
    await import("../../app/api/workspace/funding/card-quote/route.ts");
  const { context, sent, token } = harness();
  t.mock.method(Date, "now", () => NOW);
  assert.ok(context.transport.fetch);
  t.mock.method(globalThis, "fetch", context.transport.fetch);
  t.mock.method(console, "warn", () => undefined);
  const previousPool = replaceDbPoolForTests(context.database as DbPool);
  if (previousPool)
    t.after(() => {
      replaceDbPoolForTests(previousPool);
    });

  const request = (headers?: Record<string, string>) =>
    POST(
      new Request(environment.APP_URL + "/api/workspace/funding/card-quote", {
        body: JSON.stringify(REQUEST),
        headers: {
          "content-type": "application/json",
          cookie: `__Host-signudoc-dual=${token}`,
          origin: environment.APP_URL,
          ...headers,
        },
        method: "POST",
      }),
    );

  assert.equal(
    (await request({ origin: "https://elsewhere.example.test" })).status,
    403,
  );
  assert.equal((await request({ "sec-fetch-site": "same-site" })).status, 403);
  assert.equal((await request({ "content-type": "text/plain" })).status, 415);
  assert.equal((await request({ cookie: "" })).status, 401);
  const first = await request();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "private, no-store");
  assert.equal((await first.json()).quote.checkoutUrl, CHECKOUT);
  for (let i = 0; i < 4; i += 1) assert.equal((await request()).status, 200);
  const limited = await request();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("cache-control"), "private, no-store");
  const { GET } =
    await import("../../app/api/workspace/funding/card-quote/[id]/route.ts");
  const status = await GET(
    new Request(
      environment.APP_URL +
        `/api/workspace/funding/card-quote/${PROVIDER_QUOTE.id}?organizationId=${ORG}`,
      {
        headers: { cookie: `__Host-signudoc-dual=${token}` },
      },
    ),
    { params: Promise.resolve({ id: PROVIDER_QUOTE.id }) },
  );
  assert.equal(status.status, 200);
  assert.equal(status.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await status.json(), {
    topup: {
      id: PROVIDER_QUOTE.id,
      organizationId: ORG,
      usdAmountCents: 1000,
      state: "quoted",
      expiresAt: Date.parse(PROVIDER_QUOTE.expires_at),
      paidAt: null,
      depositedAt: null,
    },
  });
  assert.equal(sent.filter((request) => request.method === "POST").length, 5);
});
