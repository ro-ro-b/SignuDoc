import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isRetentionPeriod,
  RETENTION_GRACE_DAYS,
  RETENTION_PERIODS,
  retentionDueAt,
} from "./retention.ts";

// The deadline rule of a workspace's retention period. Choosing, refusing
// and applying it are checked against a real Postgres in
// src/lib/dual-tenant/retention.dbtest.ts.

const DAY_MS = 24 * 60 * 60 * 1000;
const CHOSEN = Date.parse("2026-11-18T09:00:00Z");

test("kept indefinitely has no deadline", () => {
  assert.equal(
    retentionDueAt({ changedAt: CHOSEN, periodDays: null }, CHOSEN - 900 * DAY_MS),
    null,
  );
});

test("an agreement is due at max(finished + period, chosen + 30 days)", () => {
  assert.equal(RETENTION_GRACE_DAYS, 30);

  // Finished long ago: held until 30 days after the choice.
  assert.equal(
    retentionDueAt({ changedAt: CHOSEN, periodDays: 90 }, CHOSEN - 400 * DAY_MS),
    CHOSEN + 30 * DAY_MS,
  );

  // Finished recently: its own period decides.
  assert.equal(
    retentionDueAt({ changedAt: CHOSEN, periodDays: 90 }, CHOSEN - 10 * DAY_MS),
    CHOSEN + 80 * DAY_MS,
  );

  // Never before the grace, whatever the period.
  for (const periodDays of RETENTION_PERIODS) {
    assert.ok(
      retentionDueAt({ changedAt: CHOSEN, periodDays }, 0)! >=
        CHOSEN + 30 * DAY_MS,
    );
  }
});

test("only the periods offered are accepted", () => {
  assert.deepEqual([...RETENTION_PERIODS], [90, 365, 1095, 2555]);

  for (const value of [0, 1, 7, 30, 89, 366, "90", null, undefined, 90.5]) {
    assert.equal(isRetentionPeriod(value), false, String(value));
  }

  for (const value of RETENTION_PERIODS) {
    assert.equal(isRetentionPeriod(value), true);
  }
});
