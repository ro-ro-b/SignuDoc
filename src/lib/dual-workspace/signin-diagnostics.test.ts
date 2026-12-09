import assert from "node:assert/strict";
import { test } from "node:test";

import { callDual, type DualOutcome } from "./client.ts";
import { normalizeCode } from "./flow.ts";
import { logSignInFailure } from "./signin-diagnostics.ts";

test("mixed-case email codes retain their case through the login request", async () => {
  const code = normalizeCode(" aB-3c D4 ");
  assert.equal(code, "aB3cD4");
  assert.notEqual(code, normalizeCode("AB3CD4"));
  assert.equal(normalizeCode("aB3cD4!"), null);
  let calls = 0;
  const outcome = await callDual(
    "signIn",
    {
      credential: { kind: "none" },
      body: { email: "person@example.test", otp: code },
    },
    {
      bases: {
        identity: "https://api.dual.network",
        sandbox: "https://api-sandbox.dual.network",
      },
      fetch: async (input, init) => {
        calls += 1;
        const request = new Request(input, init);
        assert.equal(request.url, "https://api.dual.network/auth/login");
        assert.equal(request.method, "POST");
        assert.equal(request.headers.get("authorization"), null);
        assert.deepEqual(await request.json(), {
          email: "person@example.test",
          otp: "aB3cD4",
        });
        return new Response(JSON.stringify({ code: 16 }), { status: 401 });
      },
    },
  );
  assert.equal(outcome.kind, "unauthenticated");
  assert.equal(calls, 1);
});

test("operator sign-in diagnostics allow only status, numeric code and UUID request id", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "warn", (line: string) => lines.push(line));
  const requestId = "01234567-89ab-cdef-0123-456789abcdef";
  const outcome = {
    kind: "unauthenticated" as const,
    status: 401 as const,
    code: 16,
    requestId,
    email: "never-log@example.test",
    otp: "aB3cD4",
    accessToken: "never-log-token",
    json: { message: "never-log-response" },
  };
  logSignInFailure(outcome);
  const line = JSON.parse(lines[0]);
  assert.equal(line.type, "security");
  assert.equal(line.category, "dual_workspace_sign_in");
  assert.deepEqual(line.metadata, {
    providerHttpStatus: 401,
    providerCode: 16,
    providerRequestId: requestId,
  });
  assert.equal(line.ipAddress, null);
  assert.equal(line.userId, null);
  assert.doesNotMatch(lines[0], /never-log|aB3cD4/);

  for (const unsafe of [
    "person@example.test",
    "Bearer credential",
    "aB3cD4",
    "id\nforged",
    "x".repeat(200),
  ]) {
    logSignInFailure({ ...outcome, requestId: unsafe });
    assert.equal(JSON.parse(lines.at(-1)!).metadata.providerRequestId, null);
  }
  logSignInFailure({
    kind: "uncertain",
    status: null,
    code: null,
    requestId: null,
  });
  assert.deepEqual(JSON.parse(lines.at(-1)!).metadata, {
    providerHttpStatus: null,
    providerCode: null,
    providerRequestId: null,
  });
  logSignInFailure({ ...outcome, code: Number.NaN } as Exclude<
    DualOutcome,
    { kind: "ok" }
  >);
  assert.equal(JSON.parse(lines.at(-1)!).metadata.providerCode, null);
});
