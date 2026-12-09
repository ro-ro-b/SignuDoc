import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";

import type { ReviewWatchResult } from "./contracts.ts";
import { handleReviewWatchCron, runReviewWatchBatch } from "./runner.ts";

const now = Date.UTC(2026, 11, 4, 9);
const fakeDb = {} as Pool;
const env = {
  SIGNUDOC_AGENT_REVIEW_CRON: "1",
  CRON_SECRET: "example-cron-secret",
};
const result: ReviewWatchResult = {
  watchId: "private-watch-id",
  scheduledFor: new Date(now).toISOString(),
  checkedAt: new Date(now).toISOString(),
  status: "missing_source",
  budgetCents: 100,
  spendCents: 0,
  thresholdCents: 50,
  batchCount: 0,
  flaggedBatches: [],
  comparisons: [],
  alertId: "private-alert-id",
};

function request(authorization = `Bearer ${env.CRON_SECRET}`) {
  return new Request(
    "https://example.test/api/internal/agent-review-watches?now=0&limit=100&watchId=caller",
    {
      headers: { authorization, "x-now": "0", "user-agent": "vercel-cron/1.0" },
    },
  );
}

test("the runner refuses disabled and unauthorized requests before calling the database", async () => {
  const run = async () => assert.fail("The watch runner must not be called");
  for (const disabled of [
    { ...env, SIGNUDOC_AGENT_REVIEW_CRON: undefined },
    { ...env, SIGNUDOC_APP: "issuance" },
    { ...env, SIGNUDOC_APP: "agreements" },
    { ...env, SIGNUDOC_APP: "agents" },
    { ...env, DUAL_WORKSPACE_NETWORK: "Mainnet" },
    { ...env, DUAL_WORKSPACE_NETWORK: "unknown" },
  ]) {
    assert.equal(
      (await handleReviewWatchCron(request(), disabled, run)).status,
      404,
    );
  }

  for (const [header, secret] of [
    ["", env.CRON_SECRET],
    ["Basic example-cron-secret", env.CRON_SECRET],
    ["Bearer wrong-secret", env.CRON_SECRET],
    ["Bearer example-retention-secret", env.CRON_SECRET],
    ["Bearer example-cron-secret", undefined],
    [
      "Bearer replace-with-example-cron-secret",
      "replace-with-example-cron-secret",
    ],
  ] as const) {
    const response = await handleReviewWatchCron(
      request(header),
      {
        ...env,
        CRON_SECRET: secret,
        RETENTION_JOB_SECRET: "example-retention-secret",
      },
      run,
    );
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
});

test("authorized cron uses server time, attempts other watches after a failure and returns counts only", async () => {
  const startedAt = Date.now();
  const attempts: string[] = [];
  const response = await handleReviewWatchCron(
    request(),
    { ...env, DUAL_WORKSPACE_NETWORK: " sandbox " },
    (serverNow) => {
      assert.ok(serverNow >= startedAt && serverNow <= Date.now());
      return runReviewWatchBatch(serverNow, {
        getDb: () => fakeDb,
        async listDueReviewWatches(database, cutoff, limit) {
          assert.equal(database, fakeDb);
          assert.equal(cutoff, serverNow);
          assert.equal(limit, 11);
          return [
            "private-first",
            "already-checked",
            "private-error",
            "private-later",
          ];
        },
        async runDueReviewWatch(database, input) {
          assert.equal(database, fakeDb);
          assert.equal(input.now, serverNow);
          attempts.push(input.watchId);
          if (input.watchId === "private-error")
            throw new Error("private database detail");
          return input.watchId === "already-checked" ? null : result;
        },
      });
    },
  );
  assert.deepEqual(attempts, [
    "private-first",
    "already-checked",
    "private-error",
    "private-later",
  ]);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), {
    attempted: 4,
    completed: 2,
    skipped: 1,
    failed: 1,
    unconfirmed: 0,
    deferred: 0,
    moreDue: false,
    status: "partial",
    retry: "next_scheduled_run",
  });
});

test("one run checks at most ten watches and leaves any backlog for the next scan", async () => {
  const ids = Array.from({ length: 11 }, (_, index) => String(index));
  const attempted: string[] = [];
  let active = 0;
  let peakConcurrency = 0;
  const summary = await runReviewWatchBatch(now, {
    getDb: () => fakeDb,
    listDueReviewWatches: async () => ids,
    async runDueReviewWatch(_database, { watchId }) {
      attempted.push(watchId);
      active++;
      peakConcurrency = Math.max(peakConcurrency, active);
      await Promise.resolve();
      active--;
      return result;
    },
  });
  assert.deepEqual(attempted, ids.slice(0, 10));
  assert.equal(peakConcurrency, 3);
  assert.equal(summary.status, "ok");
  assert.equal(summary.completed, 10);
  assert.equal(summary.moreDue, true);
  assert.equal(summary.retry, "next_scheduled_run");
});

test("the deadline reports unconfirmed and deferred watches and prevents further starts", async () => {
  const ids = ["one", "two", "three", "four"];
  const attempt = Promise.withResolvers<ReviewWatchResult>();
  const attempted: string[] = [];
  const summary = await runReviewWatchBatch(
    now,
    {
      getDb: () => fakeDb,
      listDueReviewWatches: async () => ids,
      runDueReviewWatch(_database, { watchId }) {
        attempted.push(watchId);
        return attempt.promise;
      },
    },
    40,
  );
  assert.equal(summary.status, "partial");
  assert.equal(summary.unconfirmed, 3);
  assert.equal(summary.deferred, 1);
  assert.equal(summary.retry, "next_scheduled_run");
  attempt.resolve(result);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(attempted, ids.slice(0, 3));
});

test("a failed or overdue due lookup returns retry status and starts no checks", async () => {
  const overdue = Promise.withResolvers<string[]>();
  for (const [status, list] of [
    [
      "lookup_failed",
      async () => {
        throw new Error("private database detail");
      },
    ],
    ["lookup_timed_out", () => overdue.promise],
  ] as const) {
    const summary = await runReviewWatchBatch(
      now,
      {
        getDb: () => fakeDb,
        listDueReviewWatches: list,
        runDueReviewWatch: async () =>
          assert.fail("Watch selection must finish first"),
      },
      40,
    );
    assert.equal(summary.status, status);
    assert.equal(summary.attempted, 0);
    assert.equal(summary.retry, "next_scheduled_run");
  }
  overdue.resolve(["private-id"]);
});
