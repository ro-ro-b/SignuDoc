import assert from "node:assert/strict";
import { test } from "node:test";

import {
  runLocalSettlement,
  settlementPath,
} from "../../scripts/local-install/settle-agreements.mjs";
import { signuDocAppAllowsPath } from "./signudoc-app.ts";

test("only Agreements exposes the local settlement route among the three products", () => {
  assert.equal(signuDocAppAllowsPath("agreements", settlementPath, "sandbox"), true);
  assert.equal(signuDocAppAllowsPath("agents", settlementPath, "sandbox"), false);
  assert.equal(signuDocAppAllowsPath("issuance", settlementPath, "sandbox"), false);
});

test("the local scheduler runs one authenticated bounded sweep before the next interval", async () => {
  const controller = new AbortController();
  const first = Promise.withResolvers<Response>();
  const reports: string[] = [];
  let calls = 0;
  let waits = 0;
  const run = runLocalSettlement(
    "http://127.0.0.1:3001",
    "fixture-worker-key",
    controller.signal,
    {
      fetchRun: async (url, request) => {
        assert.ok(url instanceof URL);
        assert.ok(request);
        assert.equal(url.href, "http://127.0.0.1:3001" + settlementPath);
        assert.equal(request.method, "POST");
        assert.equal(request.redirect, "error");
        assert.equal(new Headers(request.headers).get("authorization"), "Bearer fixture-worker-key");
        assert.ok(request.signal);
        calls += 1;
        return calls === 1 ? first.promise : new Response(null, { status: 200 });
      },
      wait: async (signal: AbortSignal) => {
        assert.equal(signal, controller.signal);
        waits += 1;
        if (waits === 2) controller.abort();
      },
      report: (message: string) => reports.push(message),
    },
  );
  assert.equal(calls, 1);
  assert.equal(waits, 0);
  first.resolve(new Response(null, { status: 503 }));
  await run;
  assert.equal(calls, 2);
  assert.equal(waits, 2);
  assert.deepEqual(reports, ["[install] Agreement settlement returned HTTP 503."]);
});
