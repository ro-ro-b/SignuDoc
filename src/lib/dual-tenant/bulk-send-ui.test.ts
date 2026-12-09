import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bulkPlanProblem,
  bulkNextAction,
  bulkReopenPath,
  canAdvanceBulk,
  canCancelBulk,
  readBulkBatch,
  safeBulkAttempt,
  type BulkBatchView,
  type BulkPlan,
} from "./bulk-send-ui.ts";

const plan: BulkPlan = {
  templateId: "fictional-template",
  expiresInDays: 14,
  rows: [
    {
      title: "Agreement A",
      guests: [
        { name: "Ada", email: "ada@example.test" },
        { name: "Ben", email: "ben@example.test" },
      ],
    },
    {
      title: "Agreement B",
      guests: [
        { name: "Cy", email: "cy@example.test" },
        { name: "Dee", email: "dee@example.test" },
      ],
    },
  ],
};
const batch: BulkBatchView = {
  batchId: "fictional-batch",
  state: "pending",
  reason: null,
  nativeReadback: "not_checked",
  native: null,
  rowCount: 2,
  rows: [1, 2].map((position) => ({
    position,
    state: "planned",
    envelopeId: null,
    businessRef: null,
    reason: null,
  })),
};

test("bulk preview bounds rows and roles, preserves role order and rejects duplicate guests before confirmation", () => {
  assert.equal(bulkPlanProblem(plan, 2), null);
  assert.match(
    bulkPlanProblem({ ...plan, rows: plan.rows.slice(0, 1) }, 2)!,
    /2 to 10/,
  );
  assert.match(
    bulkPlanProblem({ ...plan, rows: Array(11).fill(plan.rows[0]) }, 2)!,
    /2 to 10/,
  );
  assert.match(bulkPlanProblem({ ...plan, expiresInDays: 61 }, 2)!, /1 to 60/);
  assert.match(bulkPlanProblem(plan, 1)!, /every role/);
  const duplicate = structuredClone(plan);
  duplicate.rows[0]!.guests[1]!.email = "ADA@example.test";
  assert.match(bulkPlanProblem(duplicate, 2)!, /different email/);
  assert.deepEqual(
    plan.rows[0]!.guests.map((guest) => guest.name),
    ["Ada", "Ben"],
  );
});

test("reopen URLs contain only valid identifiers; the same submission key gives the same recovery URL", () => {
  const key = "fictional_attempt_12345678";
  assert.ok(safeBulkAttempt(key));
  assert.equal(bulkReopenPath("attempt", key), bulkReopenPath("attempt", key));
  assert.equal(
    bulkReopenPath("batch", batch.batchId),
    "/workspace/bulk-send?batch=fictional-batch",
  );
  for (const bad of [
    "short",
    "../another?email=ada@example.test",
    "has spaces in this key",
    "x".repeat(81),
  ]) {
    assert.equal(safeBulkAttempt(bad), false);
    assert.throws(() => bulkReopenPath("attempt", bad));
  }
});

test("batch readback cannot claim verified with no native receipt, omit rows, or permit held/blocked ready advancement", () => {
  assert.deepEqual(readBulkBatch(batch), batch);
  assert.equal(readBulkBatch({ ...batch, nativeReadback: "verified" }), null);
  assert.equal(readBulkBatch({ ...batch, rows: batch.rows.slice(1) }), null);
  assert.equal(
    readBulkBatch({ ...batch, rows: batch.rows.toReversed() }),
    null,
  );
  assert.ok(
    canAdvanceBulk(batch),
    "initial authorization requires an explicit action",
  );
  assert.equal(canAdvanceBulk({ ...batch, state: "held" }), false);
  assert.equal(canAdvanceBulk({ ...batch, state: "dispatched" }), false);
  assert.equal(canAdvanceBulk({ ...batch, state: "cancel_pending" }), false);
  assert.equal(canAdvanceBulk({ ...batch, state: "cancelled" }), false);
  assert.equal(canCancelBulk(batch), false);
  assert.equal(readBulkBatch({ ...batch, state: "cancelled" }), null);
  assert.equal(
    canAdvanceBulk({ ...batch, state: "ready", nativeReadback: "blocked" }),
    false,
  );
  assert.equal(
    readBulkBatch({ ...batch, reason: { private: "invalid" } }),
    null,
  );
});

test("Mainnet presents local preparation before paid row review and reconciles pending batch progress", () => {
  assert.equal(bulkNextAction(batch, true), "authorize");
  const ready = { ...batch, state: "ready" as const };
  assert.equal(bulkNextAction(ready, true), "prepare");
  assert.equal(bulkNextAction(ready, false), "send");
  const prepared = {
    ...ready,
    rows: ready.rows.map((row, index) =>
      index ? row : { ...row, state: "draft_ready" },
    ),
  };
  assert.equal(bulkNextAction(prepared, true), "send");
  assert.equal(
    bulkNextAction({ ...prepared, state: "pending" }, true),
    "authorize",
  );
  assert.equal(
    bulkNextAction(
      {
        ...ready,
        rows: ready.rows.map((row) => ({ ...row, state: "dispatched" })),
      },
      true,
    ),
    "authorize",
  );
});
