import assert from "node:assert/strict";
import { test } from "node:test";

import { followOutcomeApproval, sendOutcome } from "./client.ts";

const command = {
  action: "approve",
  caseId: "case",
  version: 2,
  permissionId: "desk",
  revision: "source-version",
};
const send = (signal: AbortSignal) =>
  sendOutcome<{ confirmation: { number: string } }>("owner", command, signal);
const pending = () =>
  Response.json(
    {
      error: "Dual is confirming the approval.",
      reason: "outcome_approval_pending",
    },
    { status: 202 },
  );
const immediate = async () => {};

test("native pending continues the identical command until the desk confirms", async (t) => {
  let calls = 0;
  let notices = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, request: { method: string; body: string }) => {
      assert.equal(url, "/api/workspace/agent-outcomes");
      assert.equal(request.method, "POST");
      assert.deepEqual(JSON.parse(request.body), {
        ...command,
        expectedWorkspaceId: "owner",
      });
      return ++calls < 3
        ? pending()
        : Response.json({ confirmation: { number: "BOOK-00001" } });
    },
  );

  const receipt = await followOutcomeApproval(
    send,
    () => notices++,
    new AbortController().signal,
    immediate,
  );
  assert.equal(receipt.confirmation.number, "BOOK-00001");
  assert.equal(calls, 3);
  assert.equal(notices, 1);
});

test("an ordinary first response failure never starts an automatic retry", async (t) => {
  const transport = t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { error: "Dual is confirming the approval." },
      { status: 503 },
    ),
  );
  await assert.rejects(
    followOutcomeApproval(
      send,
      () => assert.fail("pending status was not confirmed"),
      new AbortController().signal,
      () => assert.fail("no automatic repeat is permitted"),
    ),
    /Dual is confirming the approval/,
  );
  assert.equal(transport.mock.callCount(), 1);
});

test("a later refusal stops checks and returns the desk's error", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () =>
    ++calls === 1
      ? pending()
      : Response.json(
          { error: "The receiving permission is unavailable." },
          { status: 403 },
        ),
  );
  await assert.rejects(
    followOutcomeApproval(
      send,
      () => {},
      new AbortController().signal,
      immediate,
    ),
    /The receiving permission is unavailable/,
  );
  assert.equal(calls, 2);
});

test("persistent native pending stops within a finite number of checks", async (t) => {
  const transport = t.mock.method(globalThis, "fetch", async () => pending());
  await assert.rejects(
    followOutcomeApproval(
      send,
      () => {},
      new AbortController().signal,
      immediate,
    ),
    /You can check the same approval again/,
  );
  assert.equal(transport.mock.callCount(), 11);
});

test("leaving the review cancels the wait before the next send", async (t) => {
  const transport = t.mock.method(globalThis, "fetch", async () => pending());
  const controller = new AbortController();
  await assert.rejects(
    followOutcomeApproval(send, () => controller.abort(), controller.signal),
    { name: "AbortError" },
  );
  assert.equal(transport.mock.callCount(), 1);
});

test("leaving during an in-flight check aborts that request", async (t) => {
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, request: { signal: AbortSignal }) => {
      if (++calls === 1) return pending();
      controller.abort();
      assert.equal(request.signal.aborted, true);
      return Response.json({ confirmation: { number: "BOOK-00001" } });
    },
  );
  await assert.rejects(
    followOutcomeApproval(send, () => {}, controller.signal, immediate),
    { name: "AbortError" },
  );
  assert.equal(calls, 2);
});
