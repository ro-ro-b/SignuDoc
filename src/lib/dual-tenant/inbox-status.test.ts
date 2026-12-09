import assert from "node:assert/strict";
import test from "node:test";
import { inboxStatusOf } from "./inbox-status.ts";

test("each dashboard item belongs to exactly one status, including expiry and network holds", () => {
  const entry = { expired: false, held: null, released: false } as const;
  assert.equal(inboxStatusOf({ ...entry, status: "draft" }), "draft");
  assert.equal(inboxStatusOf({ ...entry, status: "sent" }), "sent");
  assert.equal(inboxStatusOf({ ...entry, status: "sent", expired: true }), "expired");
  assert.equal(inboxStatusOf({ ...entry, status: "declined" }), "declined");
  assert.equal(inboxStatusOf({ ...entry, status: "voided" }), "voided");
  assert.equal(inboxStatusOf({ ...entry, status: "completed" }), "awaiting");
  assert.equal(inboxStatusOf({ ...entry, status: "completed", released: true }), "sealed");
  assert.equal(inboxStatusOf({ ...entry, status: "sent", held: "key" }), "attention");
  assert.equal(inboxStatusOf({ ...entry, status: "completed", held: "owner" }), "attention");
});
