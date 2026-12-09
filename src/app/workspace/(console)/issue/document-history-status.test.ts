import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { createHistoryStatusQueue } from "./document-history-status.ts";
import type { DocumentStatus } from "./document-status.ts";

test("history checks two rows at once and drops rows that left the viewport before starting", async () => {
  const started: string[] = [];
  const reports: Array<[string, DocumentStatus | null]> = [];
  const first = Promise.withResolvers<DocumentStatus>();
  const second = Promise.withResolvers<DocumentStatus>();
  const last = Promise.withResolvers<DocumentStatus>();
  const results = [first, second, last];
  const enqueue = createHistoryStatusQueue((reference) => {
    started.push(reference);
    return results.shift()!.promise;
  });

  function check(reference: string, controller = new AbortController()) {
    return enqueue({
      reference,
      signal: controller.signal,
      report: (status) => reports.push([reference, status]),
    });
  }

  assert.equal(check("first")(), false);
  check("second");
  const offscreen = check("offscreen");
  const removed = new AbortController();
  check("removed", removed);
  check("last");
  assert.equal(offscreen(), true);
  removed.abort();
  assert.deepEqual(started, ["first", "second"]);

  first.resolve({ status: "current" });
  await setImmediate();
  assert.deepEqual(started, ["first", "second", "last"]);

  second.resolve({ status: "withdrawn" });
  last.reject(new Error("Dual read failed"));
  await setImmediate();
  assert.deepEqual(reports, [
    ["first", { status: "current" }],
    ["second", { status: "withdrawn" }],
    ["last", null],
  ]);
});

test("a canceled background check cannot overwrite the result from opening status management", async () => {
  const background = Promise.withResolvers<DocumentStatus>();
  const controller = new AbortController();
  const enqueue = createHistoryStatusQueue(() => background.promise);
  const reports: Array<DocumentStatus | null> = [];

  enqueue({
    reference: "document",
    signal: controller.signal,
    report: (status) => reports.push(status),
  });
  controller.abort();
  reports.push({ status: "withdrawn" });
  background.resolve({ status: "current" });
  await setImmediate();

  assert.deepEqual(reports, [{ status: "withdrawn" }]);
});
