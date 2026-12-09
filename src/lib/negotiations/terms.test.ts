import assert from "node:assert/strict";
import test from "node:test";
import { compareClauses } from "./terms.ts";

test("redline preserves both versions in order across an addition, a removal and an edit", () => {
  const clause = (s: string) => ({ title: s, text: s });
  const a = clause("Scope"),
    b = clause("Delivery"),
    c = clause("Fees"),
    d = clause("Schedule"),
    e = clause("Testing"),
    updated = { ...b, text: "Revised delivery" };
  const before = [a, b, c, d],
    after = [e, a, updated, c];
  const rows = compareClauses(before, after);
  assert.deepEqual(rows, [
    { before: undefined, after: e },
    { before: a, after: a },
    { before: b, after: updated },
    { before: c, after: c },
    { before: d, after: undefined },
  ]);
  assert.deepEqual(
    rows.flatMap((r) => (r.before ? [r.before] : [])),
    before,
  );
  assert.deepEqual(
    rows.flatMap((r) => (r.after ? [r.after] : [])),
    after,
  );
});
