import assert from "node:assert/strict";
import test from "node:test";
import {
  kickoffReadbackOutcome,
  readWorkspaceAgreement,
  savedKickoffStatus,
  type KickoffReadbackRequest,
} from "./kickoff-feedback.ts";

const timeout = { action: "start", status: 504 } as const;
const draft = { envelope: { id: "agreement-1", status: "draft" } } as const;
const saved = { ...draft, kickoff: { state: "pending" } } as const;
const held = { ...draft, kickoff: { state: "needs_owner" } } as const;

test("a timed-out Start checks the exact agreement with GET and uses the saved kickoff", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ view: saved }),
  );
  const reply = await readWorkspaceAgreement("agreement-1");
  assert.equal(fetch.mock.callCount(), 1);
  const [path, init] = fetch.mock.calls[0]!.arguments;
  assert.equal(path, "/api/workspace/agreements/agreement-1");
  assert.equal(init?.method ?? "GET", "GET");
  assert.equal(init?.body, undefined);
  assert.deepEqual(kickoffReadbackOutcome(timeout, reply.view), {
    state: "current",
  });
});

test("an unreadable or unchanged draft cannot confirm the outcome of an ambiguous Start", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ view: saved }),
  );
  const wrongId = await readWorkspaceAgreement("agreement-2");
  for (const failure of [
    timeout,
    { action: "start", status: 0 },
    {
      action: "start",
      status: 409,
      code: "dual_uncertain",
      error: "Uncertain",
    },
  ] satisfies KickoffReadbackRequest[]) {
    assert.deepEqual(kickoffReadbackOutcome(failure, wrongId.view), {
      state: "unknown",
    });
    assert.deepEqual(kickoffReadbackOutcome(failure, draft), {
      state: "unknown",
    });
  }
  assert.deepEqual(kickoffReadbackOutcome(timeout, held), { state: "current" });
  assert.deepEqual(
    kickoffReadbackOutcome(timeout, { envelope: { status: "sent" } }),
    { state: "current" },
  );
});

test("definite rejections survive readback only while their action is still relevant", () => {
  const failure = {
    action: "start",
    status: 409,
    code: "conflict",
    error: "Review the current draft.",
  } as const;
  assert.deepEqual(kickoffReadbackOutcome(failure, draft), {
    state: "rejected",
    message: failure.error,
  });
  assert.deepEqual(kickoffReadbackOutcome(failure, saved), {
    state: "current",
  });
  assert.deepEqual(
    kickoffReadbackOutcome({ ...failure, action: "resume" }, held),
    { state: "rejected", message: failure.error },
  );
  assert.deepEqual(
    kickoffReadbackOutcome({ ...failure, action: "check" }, held),
    { state: "current" },
  );
});

test("saved kickoff copy follows the issuance, approval and owner gates", () => {
  const issued = { stages: [{ stage: "issued", state: "confirmed" }] } as const;
  assert.match(
    savedKickoffStatus({ ...saved, approval: null, record: null }),
    /checking the agreement on Dual/,
  );
  assert.match(
    savedKickoffStatus({ ...saved, approval: null, record: issued }),
    /Dual confirmed.*preparing invitations/,
  );
  assert.match(
    savedKickoffStatus({
      ...saved,
      approval: {
        state: "pending",
        objectId: null,
        actionId: null,
      },
      record: issued,
    }),
    /every required approval/,
  );
  assert.equal(
    savedKickoffStatus({
      kickoff: {
        ...held.kickoff,
        problem: "Authorize the closure policy.",
        canResume: true,
      },
      approval: null,
      record: issued,
    }),
    "Authorize the closure policy.",
  );
});
