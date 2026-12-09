import assert from "node:assert/strict";
import { test } from "node:test";
import { followSubmittedReceipt } from "./submitted-receipt.ts";

const check = {
  area: "intake",
  id: "00000000-0000-4000-8000-000000000001",
  kind: "exercise",
  reference: "request",
  until: Date.now() + 45_000,
  proof: "original",
};
const pending = (c = check) =>
  Response.json({ code: "native_receipt_pending", check: c }, { status: 202 });

test("the client stops after bounded receipt reads and never finalizes an unconfirmed draft", async () => {
  const calls: string[] = [];
  await assert.rejects(
    followSubmittedReceipt(
      pending(),
      new AbortController().signal,
      () => {},
      async (url, init) => {
        assert.equal(
          String(url),
          "/api/workspace/intake/" + check.id + "/receipt",
        );
        calls.push(JSON.parse(String(init?.body)).action);
        return pending();
      },
      async () => {},
    ),
    /Review the saved action/,
  );
  assert.deepEqual(calls, Array(7).fill("read_receipt"));
});

test("a changed ticket, refusal and unstarted action each stop immediately", async () => {
  for (const next of [
    pending({ ...check, proof: "changed" }),
    Response.json({}, { status: 409 }),
  ]) {
    let reads = 0;
    await assert.rejects(
      followSubmittedReceipt(
        pending(),
        new AbortController().signal,
        () => {},
        async () => {
          reads++;
          return next;
        },
        async () => {},
      ),
      /Review/,
    );
    assert.equal(reads, 1);
  }
  const unstarted = Response.json({ code: "not_ready" }, { status: 409 });
  assert.equal(
    await followSubmittedReceipt(
      unstarted,
      new AbortController().signal,
      assert.fail,
      async () => assert.fail(),
    ),
    unstarted,
  );
});

test("leaving the screen cancels polling", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    followSubmittedReceipt(
      pending(),
      controller.signal,
      () => {},
      async () => assert.fail(),
    ),
    /abort/i,
  );
});
