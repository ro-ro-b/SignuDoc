import assert from "node:assert/strict";
import { test } from "node:test";
import {
  frozenRoutingOf,
  isTenantRouting,
  mixedRouting,
  routingGroupsOf,
  routingPredecessor,
  tenantRecordOf,
} from "./protocol.ts";
import { documentBytes } from "./snapshot.ts";

test("mixed routing requires 1–10 roles in contiguous, explicitly numbered groups", () => {
  for (const groups of [
    [1],
    [1, 1, 2],
    [1, 2, 2, 3],
    Array(10).fill(1),
    Array.from({ length: 10 }, (_, i) => i + 1),
  ]) {
    const routing = mixedRouting(groups);
    assert.ok(isTenantRouting(routing));
    assert.deepEqual(routingGroupsOf(routing, groups.length), groups);
  }
  for (const groups of [
    [],
    Array(11).fill(1),
    [0],
    [2],
    [1, 3],
    [1, 2, 1],
    [1, 1.5],
    [1, "2"],
  ]) {
    assert.throws(() => mixedRouting(groups));
  }
  for (const value of [
    "mixed:",
    "mixed:01,1,2",
    "mixed:1, 1,2",
    "mixed:1,2,1",
    "unknown",
  ]) {
    assert.equal(isTenantRouting(value), false);
  }
  assert.throws(() => routingGroupsOf("mixed:1,1,2", 2));
  assert.deepEqual(
    [1, 2, 3, 4].map((p) => routingPredecessor(p, "mixed:1,2,2,3")),
    [0, 1, 1, 3],
  );
  assert.deepEqual(
    [1, 2, 3].map((p) => routingPredecessor(p, "ordered")),
    [0, 1, 2],
  );
  assert.deepEqual(
    [1, 2, 3].map((p) => routingPredecessor(p, "parallel")),
    [0, 0, 0],
  );
});

test("mixed routing is frozen into the manifest and rejects draft drift, count drift and v1 reuse", () => {
  const manifest = documentBytes({ routing: "mixed:1,1,2" });
  const agreement = {
    draftRouting: "mixed:1,1,2",
    manifest,
    policy: "owner-update-v2",
    recordVersion: 2,
    signerCount: 3,
  };
  assert.equal(frozenRoutingOf(manifest), "mixed:1,1,2");
  assert.equal(tenantRecordOf(agreement).routing, "mixed:1,1,2");
  assert.throws(() =>
    tenantRecordOf({ ...agreement, draftRouting: "mixed:1,2,2" }),
  );
  assert.throws(() => tenantRecordOf({ ...agreement, signerCount: 2 }));
  assert.throws(() =>
    tenantRecordOf({
      ...agreement,
      policy: "owner-update-v1",
      recordVersion: 1,
      signerCount: null,
    }),
  );
  assert.equal(frozenRoutingOf(documentBytes({})), "ordered");
});
