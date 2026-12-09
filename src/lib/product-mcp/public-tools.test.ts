import assert from "node:assert/strict";
import test from "node:test";
import { actionFees } from "./public-tools.ts";

const objectId = "a".repeat(24);
const receiptId = "b".repeat(24);
const otherId = "c".repeat(24);
const fixture = {
  id: receiptId,
  status: "completed",
  name: "mint",
  when_created: "2026-11-26T12:00:00Z",
  total_fee: "0.02",
  total_fee_wei: "9975957941361318859",
  token_price: "0.002",
  affected_objects: [{ id: objectId }],
};
test("fees use exact base units and verify the requested object and actions", async () => {
  const get = async (url: string) => ({
    action_logs: [{ ...fixture, id: new URL(url).searchParams.get("id") }],
  });
  const value = await actionFees(
    "sandbox",
    objectId,
    [receiptId, otherId],
    get,
  );
  assert.equal(value.totalDual, "19.951915882722637718");
  assert.equal(value.totalUsd, "0.04");
  assert.equal(value.testFunds, true);
  await assert.rejects(
    actionFees("sandbox", objectId, [receiptId, receiptId], get),
    /only once/,
  );
  for (const invalid of [
    { id: otherId },
    { status: "pending" },
    { affected_objects: [] },
    { affected_objects: [{ id: otherId }] },
  ]) {
    await assert.rejects(
      actionFees("sandbox", objectId, [receiptId], async () => ({
        action_logs: [{ ...fixture, ...invalid }],
      })),
    );
  }
});
