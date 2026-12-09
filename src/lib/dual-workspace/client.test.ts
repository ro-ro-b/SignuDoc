import assert from "node:assert/strict";
import { test } from "node:test";

import {
  callDual,
  DUAL_OPERATIONS,
  parseRetryAfter,
  type DualTransport,
} from "./client.ts";
import {
  DUAL_IDENTITY_ORIGIN,
  DUAL_SANDBOX_ORIGIN,
  WorkspaceError,
} from "./protocol.ts";

const ORG = "6aafb4630b597dfef445a99b";
const OTHER_ORG = "6aafb4630b597dfef445a99c";

type Seen = {
  body: string | null;
  headers: Headers;
  method: string;
  redirect: string;
  url: string;
};

function recording(
  answer: (seen: Seen, attempt: number) => Response | Promise<Response>,
): { seen: Seen[]; transport: DualTransport } {
  const seen: Seen[] = [];
  const transport: DualTransport = {
    bases: { identity: DUAL_IDENTITY_ORIGIN, sandbox: DUAL_SANDBOX_ORIGIN },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const entry: Seen = {
        body: request.body ? await request.text() : null,
        headers: request.headers,
        method: request.method,
        redirect: request.redirect,
        url: request.url,
      };

      seen.push(entry);

      return answer(entry, seen.length);
    },
    sleep: async () => undefined,
  };

  return { seen, transport };
}

const ok = (body: unknown = {}) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status: 200,
  });
const fail = (
  status: number,
  code?: number,
  headers: Record<string, string> = {},
) =>
  new Response(
    JSON.stringify(code === undefined ? {} : { code, message: "x" }),
    {
      headers: { "content-type": "application/json", ...headers },
      status,
    },
  );

const scoped = (organizationId: string | null = ORG) => ({
  kind: "access" as const,
  organizationId,
  token: "access-token-value",
});

test("network operations require an organization and the faucet is restricted to Sandbox", () => {
  const sandbox = Object.entries(DUAL_OPERATIONS)
    .filter(([, spec]) => spec.plane === "sandbox")
    .map(([name]) => name)
    .sort();

  assert.deepEqual(sandbox, [
    "claimFaucet",
    "readFaucet",
  ]);

  // Nothing on the network is reachable without a token scoped to an
  // organization.
  for (const [name, spec] of Object.entries(DUAL_OPERATIONS)) {
    if (spec.plane !== "identity") {
      assert.equal(spec.auth, "access", name);
      assert.notEqual(spec.scope, "none", name);
    }
  }
});

test("balance and faucet calls go to api-sandbox.dual.network with the organization's token", async () => {
  const { seen, transport } = recording(() => ok({ amount: "0" }));

  await callDual(
    "readBalance",
    { credential: scoped(), params: { organizationId: ORG } },
    transport,
  );
  await callDual(
    "claimFaucet",
    { credential: scoped(), params: { organizationId: ORG } },
    transport,
  );

  assert.equal(
    seen[0]?.url,
    `https://api-sandbox.dual.network/organizations/${ORG}/balance`,
  );
  assert.equal(
    seen[1]?.url,
    `https://api-sandbox.dual.network/organizations/${ORG}/faucet`,
  );
  assert.equal(seen[1]?.method, "POST");
  // "No request body ... is accepted."
  assert.equal(seen[1]?.body, null);
  assert.equal(seen[1]?.headers.get("content-type"), null);
  assert.equal(
    seen[1]?.headers.get("authorization"),
    "Bearer access-token-value",
  );
  // The token is in the header and nowhere else.
  assert.equal(seen[1]?.url.includes("access-token-value"), false);
  assert.equal(seen[1]?.redirect, "manual");
});

test("Mainnet calls the fixed gateway for the selected organization and refuses both faucet operations before transport", async () => {
  const { seen, transport } = recording(() => ok({ amount: "7" }));
  const mainnet = { ...transport, bases: { ...transport.bases, network: "mainnet" as const } };
  const input = { credential: scoped(), params: { organizationId: ORG } };
  await callDual("readBalance", input, mainnet);
  assert.equal(seen[0]?.url, `https://api.dual.network/organizations/${ORG}/balance`);
  for (const operation of ["readFaucet", "claimFaucet"] as const) {
    await assert.rejects(callDual(operation, input, mainnet), /available on Dual Sandbox only/);
  }
  assert.equal(seen.length, 1);
});

test("a network call needs a token scoped to exactly that organization", async () => {
  const { seen, transport } = recording(() => ok({}));

  for (const credential of [scoped(null), scoped(OTHER_ORG)]) {
    await assert.rejects(
      callDual(
        "claimFaucet",
        { credential, params: { organizationId: ORG } },
        transport,
      ),
      (error) =>
        error instanceof WorkspaceError && error.code === "credential_scope",
    );
  }

  await assert.rejects(
    callDual(
      "listTemplates",
      { credential: scoped(ORG), query: { org_id: OTHER_ORG, limit: "25" } },
      transport,
    ),
    (error) =>
      error instanceof WorkspaceError && error.code === "credential_scope",
  );
  await assert.rejects(
    callDual(
      "listObjects",
      { credential: scoped(null), query: { limit: "5" } },
      transport,
    ),
    (error) =>
      error instanceof WorkspaceError && error.code === "credential_scope",
  );
  await assert.rejects(
    callDual(
      "readBalance",
      {
        credential: { kind: "none" },
        params: { organizationId: ORG },
      },
      transport,
    ),
    WorkspaceError,
  );
  assert.equal(seen.length, 0);
});

test("ids, query values and bodies are checked before anything is sent", async () => {
  const { seen, transport } = recording(() => ok({}));

  await assert.rejects(
    callDual(
      "readBalance",
      {
        credential: scoped("../../wallets/me"),
        params: { organizationId: "../../wallets/me" },
      },
      transport,
    ),
    WorkspaceError,
  );
  await assert.rejects(
    callDual(
      "listObjects",
      { credential: scoped(), query: { owner: "0xabc" } },
      transport,
    ),
    WorkspaceError,
  );
  await assert.rejects(
    callDual(
      "claimFaucet",
      {
        body: { amount: "1" },
        credential: scoped(),
        params: { organizationId: ORG },
      },
      transport,
    ),
    WorkspaceError,
  );
  assert.equal(seen.length, 0);
});

test("identity calls go to Dual's API, and sign-up names no organization", async () => {
  const { seen, transport } = recording(() => ok({}));

  await callDual(
    "registerAccount",
    { body: { email: "a@example.com" }, credential: { kind: "none" } },
    transport,
  );
  await callDual(
    "refreshSession",
    { credential: { kind: "refresh", token: "refresh-token-value" } },
    transport,
  );

  assert.equal(seen[0]?.url, "https://api.dual.network/organizations/wallets");
  assert.deepEqual(JSON.parse(seen[0]?.body ?? "{}"), {
    email: "a@example.com",
  });
  assert.equal(seen[0]?.headers.get("authorization"), null);
  assert.equal(seen[1]?.url, "https://api.dual.network/auth/refresh-token");
  assert.equal(
    seen[1]?.headers.get("authorization"),
    "Bearer refresh-token-value",
  );
});

test("a failed read is tried again; a write is sent once and its lost answer is uncertain", async () => {
  const flaky = recording((_, attempt) =>
    attempt < 3 ? fail(502) : ok({ amount: "1" }),
  );
  const read = await callDual(
    "readBalance",
    { credential: scoped(), params: { organizationId: ORG } },
    flaky.transport,
  );

  assert.equal(read.kind, "ok");
  assert.equal(flaky.seen.length, 3);

  const lost = recording(() => {
    throw new TypeError("socket hang up");
  });
  const write = await callDual(
    "claimFaucet",
    { credential: scoped(), params: { organizationId: ORG } },
    lost.transport,
  );

  assert.equal(write.kind, "uncertain");
  assert.equal(lost.seen.length, 1);

  const gateway = recording(() => fail(504, 4));
  const timedOut = await callDual(
    "createOrganization",
    { body: { fqdn: "a.example", name: "A" }, credential: scoped(null) },
    gateway.transport,
  );

  assert.equal(timedOut.kind, "uncertain");
  assert.equal(gateway.seen.length, 1);
});

test("Dual's answers are classified so callers can act safely", async () => {
  const cases: Array<[Response, string]> = [
    [fail(409, 10), "refused"],
    [fail(401, 16), "unauthenticated"],
    [fail(429, 8, { "retry-after": "30" }), "rate_limited"],
    [fail(503, 14), "unavailable"],
    [fail(500, 13), "uncertain"],
    [
      new Response(null, {
        headers: { location: "https://evil.example" },
        status: 302,
      }),
      "uncertain",
    ],
    [new Response("not json", { status: 200 }), "uncertain"],
  ];

  for (const [response, kind] of cases) {
    const { seen, transport } = recording(() => response.clone());
    const outcome = await callDual(
      "createOrganization",
      { body: { fqdn: "a.example", name: "A" }, credential: scoped(null) },
      transport,
    );

    assert.equal(outcome.kind, kind, `${String(response.status)}`);
    assert.equal(seen.length, 1);

    if (outcome.kind === "rate_limited") {
      assert.equal(outcome.retryAfterSeconds, 30);
    }
  }
});

test("a redirect is never followed", async () => {
  const { seen, transport } = recording(
    () =>
      new Response(null, {
        headers: { location: "https://evil.example/" },
        status: 307,
      }),
  );
  const outcome = await callDual(
    "readAccount",
    { credential: scoped(null) },
    transport,
  );

  assert.equal(outcome.kind, "unavailable");
  assert.ok(seen.every((entry) => entry.url.startsWith(DUAL_IDENTITY_ORIGIN)));
});

test("an answer larger than the limit is not read", async () => {
  const { transport } = recording(() => ok({ pad: "x".repeat(600 * 1024) }));
  const outcome = await callDual(
    "readAccount",
    { credential: scoped(null) },
    {
      ...transport,
      limits: {
        attempts: 1,
        backoffMs: [],
        maxResponseBytes: 512 * 1024,
        timeoutMs: 1000,
      },
    },
  );

  assert.equal(outcome.kind, "unavailable");
});

test("Retry-After is read in both of its forms", () => {
  assert.equal(parseRetryAfter("12"), 12);
  assert.equal(parseRetryAfter("0"), 1);
  assert.equal(
    parseRetryAfter(
      "Wed, 18 Nov 2026 10:00:30 GMT",
      Date.parse("2026-11-18T10:00:00Z"),
    ),
    30,
  );
  assert.equal(parseRetryAfter("soon"), null);
  assert.equal(parseRetryAfter(null), null);
});
