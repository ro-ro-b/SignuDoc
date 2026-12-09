import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { openTestDatabase } from "../db/test-database.ts";
import { importReviewBatch, type RateRule } from "./analysis.ts";
import { northlineExample } from "./example.ts";
import {
  adoptStandingReviewRule,
  configureReviewWatch,
  disableStandingReviewRule,
  importStoredReview,
  listDueReviewWatches,
  listStoredReviews,
  previewStoredReview,
  readStoredReview,
  runDueReviewWatch,
  saveReviewCorrection,
  undoReviewCorrection,
} from "./store.ts";

const rate: RateRule = {
  lane: "Sydney to Bathurst",
  chargeType: "Rural surcharge",
  amountCents: 14_000,
  effectiveFrom: "2026-11-01",
  reference: "December rate confirmation",
};

function freight(
  label: string,
  disputeCents = 12_000,
  carrier = "Coast Freight",
  lane = rate.lane,
) {
  return importReviewBatch({
    label,
    carrier,
    shipmentsCsv: `Shipment ID,Lane,Shipment date,Charge type,Billed amount
C-001,${lane},2026-12-02,${rate.chargeType},${((10_000 + disputeCents) / 100).toFixed(2)}`,
    ratesCsv: `Lane,Charge type,Rate,Effective from,Reference
${rate.lane},${rate.chargeType},100.00,${rate.effectiveFrom},Original rate card`,
  });
}

async function setup(t: TestContext) {
  const database = await openTestDatabase();
  const owners: { id: string; walletId: string; organizationId: string }[] = [];
  for (const name of ["Coast owner", "Other owner"]) {
    const id = randomUUID();
    const walletId = randomBytes(12).toString("hex");
    const organizationId = randomBytes(12).toString("hex");
    await database.query(
      `insert into dual_workspaces
        (id,wallet_id,wallet_address,organization_id,organization_name,fqdn,status,created_at,updated_at)
        values ($1,$2,$3,$4,$5,$6,'active',1,1)`,
      [
        id,
        walletId,
        "0x" + randomBytes(20).toString("hex"),
        organizationId,
        name,
        id + ".test",
      ],
    );
    owners.push({ id, walletId, organizationId });
  }
  const [owner, other] = owners;
  t.after(async () => {
    await database.query(
      "delete from dual_workspaces where id = any($1::text[])",
      [owners.map(({ id }) => id)],
    );
    await database.end();
  });
  let now = Date.parse("2026-12-01T12:00:00Z");
  const context = { database, now: () => now, key: { key: randomBytes(32) } };
  return {
    database,
    owner,
    other,
    context,
    setNow: (date: string) => {
      now = Date.parse(date);
      return now;
    },
    add: (
      label: string,
      disputeCents?: number,
      carrier?: string,
      lane?: string,
    ) =>
      importStoredReview(context, owner, {
        requestId: randomUUID(),
        batch: freight(label, disputeCents, carrier, lane),
      }),
  };
}

test("retained freight outcomes scope preview, retry, adoption and undo to the exact owner", async (t) => {
  const { database, owner, other, context, add } = await setup(t);
  const earlier = await add("Earlier import");
  const importInput = {
    requestId: randomUUID(),
    batch: freight("Current import"),
  };
  const current = await importStoredReview(context, owner, importInput);
  assert.deepEqual(
    await importStoredReview(context, owner, importInput),
    current,
  );
  await assert.rejects(
    () =>
      importStoredReview(context, owner, {
        ...importInput,
        batch: freight("Different upload"),
      }),
    { status: 409 },
  );
  await add("Later import");
  await add("Other carrier", 12_000, "Jet Freight");
  await importStoredReview(context, other, {
    requestId: randomUUID(),
    batch: freight("Private outsider upload"),
  });
  await assert.rejects(
    () =>
      importStoredReview(context, owner, {
        requestId: randomUUID(),
        batch: northlineExample,
      }),
    { status: 400 },
  );
  await assert.rejects(() => readStoredReview(database, other, current.id), {
    status: 404,
  });
  await assert.rejects(
    () => listStoredReviews(database, { ...owner, walletId: other.walletId }),
    { status: 404 },
  );

  const input = { batchId: current.id, expectedVersion: 1, rate };
  const rehearsal = await previewStoredReview(context, owner, input);
  assert.equal(rehearsal.preview.current.disputeCents, 12_000);
  assert.equal(rehearsal.preview.preview.disputeCents, 8_000);
  assert.equal(rehearsal.preview.estimatedEffectCents, 4_000);
  assert.deepEqual(
    rehearsal.previousBatches.map(({ id }) => id),
    [earlier.id],
  );
  assert.equal(
    (await readStoredReview(database, owner, current.id)).version,
    1,
  );

  const save = {
    ...input,
    requestId: randomUUID(),
    previewToken: rehearsal.previewToken,
  };
  await assert.rejects(
    () =>
      saveReviewCorrection(context, owner, {
        ...save,
        rate: { ...rate, amountCents: 13_900 },
      }),
    { status: 409 },
  );
  const corrected = await saveReviewCorrection(context, owner, save);
  assert.deepEqual(await saveReviewCorrection(context, owner, save), corrected);
  assert.equal(corrected.version, 2);
  assert.equal(corrected.revisions[0].rate?.amountCents, 14_000);
  const beforeAdoption = await add("Before adoption");
  assert.equal(beforeAdoption.disputeCents, 12_000);

  const historyPreview = await previewStoredReview(context, owner, {
    ...input,
    expectedVersion: 2,
  });
  const adopt = {
    batchId: current.id,
    expectedVersion: 2,
    requestId: randomUUID(),
    previewToken: historyPreview.previewToken,
  };
  const rule = await adoptStandingReviewRule(context, owner, adopt);
  assert.deepEqual(await adoptStandingReviewRule(context, owner, adopt), rule);
  assert.equal(rule.sourceVersion, 2);
  assert.equal(
    (await readStoredReview(database, owner, current.id)).version,
    2,
  );
  assert.equal(
    (await readStoredReview(database, owner, earlier.id)).disputeCents,
    12_000,
  );
  assert.equal((await listStoredReviews(database, other)).rules.length, 0);
  const later = await add("After adoption", 12_000, "coast freight");
  assert.equal(later.disputeCents, 8_000);
  assert.equal(later.originalBatch.rates[0].amountCents, 10_000);

  const undo = {
    requestId: randomUUID(),
    batchId: current.id,
    expectedVersion: 2,
  };
  const undone = await undoReviewCorrection(context, owner, undo);
  assert.deepEqual(await undoReviewCorrection(context, owner, undo), undone);
  assert.equal(undone.disputeCents, 12_000);
  assert.equal(undone.revisions[0].restoredFromVersion, 1);
  assert.equal(
    (await readStoredReview(database, owner, current.id, 2)).disputeCents,
    8_000,
  );
  assert.equal(
    (await listStoredReviews(database, owner)).rules[0].disabledAt,
    null,
  );
  await assert.rejects(
    () =>
      saveReviewCorrection(context, owner, {
        ...save,
        requestId: randomUUID(),
      }),
    { status: 409 },
  );

  const disable = {
    requestId: randomUUID(),
    sourceBatchId: rule.sourceBatchId,
    sourceVersion: rule.sourceVersion,
  };
  await assert.rejects(
    () => disableStandingReviewRule(context, other, disable),
    { status: 404 },
  );
  const disabled = await disableStandingReviewRule(context, owner, disable);
  assert.ok(disabled.disabledAt);
  assert.deepEqual(
    await disableStandingReviewRule(context, owner, disable),
    disabled,
  );
  assert.equal((await add("After disable")).disputeCents, 12_000);
  assert.equal(
    (await readStoredReview(database, owner, later.id)).disputeCents,
    8_000,
  );
});

test("Friday watch checks fresh imports once, compares amounts in order and honours pause", async (t) => {
  const { database, owner, other, context, add, setNow } = await setup(t);
  await add("Enrollment baseline", 12_000);
  const defaults = {
    carrier: "Coast Freight",
    thresholdCents: 10_000,
    budgetCents: 125,
  };
  const enable = {
    ...defaults,
    requestId: randomUUID(),
    expectedVersion: 0,
    status: "active" as const,
  };
  const watch = await configureReviewWatch(context, owner, enable);
  assert.equal(watch.nextRunAt, "2026-12-04T09:00:00.000Z");
  assert.deepEqual(await configureReviewWatch(context, owner, enable), watch);
  await assert.rejects(
    () =>
      configureReviewWatch(context, owner, {
        ...enable,
        requestId: randomUUID(),
      }),
    { status: 409 },
  );
  assert.deepEqual(
    await listDueReviewWatches(
      database,
      Date.parse("2026-12-04T08:59:59Z"),
      10,
    ),
    [],
  );
  await add("Exactly threshold", 22_000);
  await add("Above threshold", 32_500);
  await add("Downward change", 20_000);
  await add("Other carrier", 888_000, "Jet Freight");
  await importStoredReview(context, other, {
    requestId: randomUUID(),
    batch: freight("Other owner", 999_999),
  });

  const due = setNow("2026-12-04T09:00:00Z");
  assert.ok((await listDueReviewWatches(database, due, 25)).includes(watch.id));
  const checks = await Promise.all([
    runDueReviewWatch(database, { watchId: watch.id, now: due }),
    runDueReviewWatch(database, { watchId: watch.id, now: due }),
  ]);
  const completed = checks.find(Boolean)!;
  assert.equal(checks.filter(Boolean).length, 1);
  assert.equal(completed.status, "flagged");
  assert.equal(completed.spendCents, 0);
  assert.equal(completed.budgetCents, 125);
  assert.equal(completed.batchCount, 3);
  assert.deepEqual(
    completed.comparisons.map(({ priorDisputeCents, deltaCents }) => [
      priorDisputeCents,
      deltaCents,
    ]),
    [
      [12_000, 10_000],
      [22_000, 10_500],
      [32_500, -12_500],
    ],
  );
  assert.deepEqual(
    completed.flaggedBatches.map(({ label }) => label),
    ["Above threshold", "Downward change"],
  );
  assert.deepEqual(
    (await listStoredReviews(database, owner)).watches[0].latestResult,
    completed,
  );

  const pause = await configureReviewWatch(context, owner, {
    ...defaults,
    requestId: randomUUID(),
    expectedVersion: 1,
    status: "paused",
  });
  assert.equal(pause.nextRunAt, null);
  await add("Unmatched rate", 80_000, defaults.carrier, "Sydney to Tamworth");
  const pausedDue = setNow("2026-12-11T09:00:00Z");
  assert.equal(
    await runDueReviewWatch(database, { watchId: watch.id, now: pausedDue }),
    null,
  );
  const resumed = await configureReviewWatch(context, owner, {
    ...defaults,
    requestId: randomUUID(),
    expectedVersion: 2,
    status: "active",
  });
  assert.equal(resumed.nextRunAt, "2026-12-18T09:00:00.000Z");
  const firstMissing = await runDueReviewWatch(database, {
    watchId: watch.id,
    now: setNow(resumed.nextRunAt!),
  });
  assert.equal(firstMissing?.status, "missing_source");
  assert.equal(firstMissing?.batchCount, 1);
  assert.equal(firstMissing?.comparisons[0].priorDisputeCents, 20_000);
  assert.equal(firstMissing?.comparisons[0].deltaCents, null);

  const stillMissing = await runDueReviewWatch(database, {
    watchId: watch.id,
    now: setNow("2026-12-25T09:00:00Z"),
  });
  assert.equal(stillMissing?.status, "missing_source");
  assert.equal(stillMissing?.batchCount, 0);
  assert.equal(stillMissing?.alertId, firstMissing?.alertId);
  const disabled = await configureReviewWatch(context, owner, {
    ...defaults,
    requestId: randomUUID(),
    expectedVersion: 3,
    status: "disabled",
  });
  assert.equal(disabled.nextRunAt, null);
});
