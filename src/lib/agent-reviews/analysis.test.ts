import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeReviewBatch,
  applyRateRevision,
  formatReviewCurrency,
  importReviewBatch,
  previewRateRevision,
  ReviewValidationError,
  validateReviewBatch,
} from "./analysis.ts";
import {
  northlineExample,
  northlineExampleCsv,
  northlineExampleRevision,
} from "./example.ts";

const singleImport = {
  label: "November invoices",
  carrier: "Actual carrier",
  shipmentsCsv:
    "Shipment ID,Lane,Shipment date,Charge type,Billed amount\nX1,SYD-MEL,2026-11-07,Fuel,92.00",
  ratesCsv: "Lane,Charge type,Rate,Effective from\nSYD-MEL,Fuel,90,2026-11-01",
};

test("the fictional exercise uses 200 shipment rows and preserves its original outcome when previewing", () => {
  const snapshot = analyzeReviewBatch(northlineExample);
  const preview = previewRateRevision(
    northlineExample,
    northlineExampleRevision,
  );
  assert.equal(northlineExample.source, "example");
  assert.equal(snapshot.shipmentCount, 200);
  assert.equal(snapshot.disputedShipmentCount, 8);
  assert.equal(snapshot.disputeCents, 146_000);
  assert.equal(snapshot.highestImpactAssumption?.rate.lane, "Sydney–Brisbane");
  assert.equal(snapshot.highestImpactAssumption?.disputeCents, 46_400);
  assert.match(
    snapshot.highestImpactAssumption?.evidenceNeeded ?? "",
    /approved rate card or amendment/,
  );
  assert.equal(preview.current.disputeCents, 146_000);
  assert.equal(preview.preview.disputedShipmentCount, 6);
  assert.equal(preview.preview.disputeCents, 127_600);
  assert.equal(preview.estimatedEffectCents, 18_400);
  assert.equal(preview.disputeDeltaCents, -18_400);
  assert.deepEqual(
    preview.affectedRows.map((row) => [
      row.id,
      row.currentDisputeCents,
      row.previewDisputeCents,
    ]),
    [
      ["EX-001", 9_200, 0],
      ["EX-002", 9_200, 0],
    ],
  );
  assert.equal(analyzeReviewBatch(northlineExample).disputeCents, 146_000);
  assert.equal(formatReviewCurrency(snapshot.disputeCents), "A$1,460.00");
  assert.equal(formatReviewCurrency(preview.disputeDeltaCents), "-A$184.00");
  assert.equal(
    formatReviewCurrency(Number.MAX_SAFE_INTEGER),
    "A$90,071,992,547,409.91",
  );
});

test("example CSV files round-trip shipment and rate evidence through the normal import", () => {
  const batch = importReviewBatch({
    label: northlineExample.label,
    carrier: northlineExample.carrier,
    ...northlineExampleCsv,
  });
  assert.deepEqual(batch, { ...northlineExample, source: "imported" });
});

test("real CSV imports accept common headers, quotations, CRLF, BOM and exact monetary cents", () => {
  const batch = importReviewBatch({
    label: "  Actual October batch  ",
    carrier: "  Actual carrier ",
    shipmentsCsv:
      '\uFEFFConsignment ID,Route,Ship date,Charge code,Charged amount\r\nX1,"Sydney, Melbourne",2026-10-19,Fuel,"AUD 1,234.05"\r\nX1,"Sydney, Melbourne",2026-10-19,Base,50.09\r\nX2,Other,2026-10-19,Fuel,5.01\r\n',
    ratesCsv:
      'Lane,Charge Type,Rate,Effective Date,Document Reference\r\n"sydney, melbourne",fuel,"A$ 1,000.10",2026-10-01,"Card ""B"""\r\n"sydney, melbourne",base,50.10,2026-10-01,\r\n',
  });
  const result = analyzeReviewBatch(batch);
  assert.equal(batch.label, "Actual October batch");
  assert.equal(batch.carrier, "Actual carrier");
  assert.equal(result.shipmentCount, 2);
  assert.equal(result.chargeCount, 3);
  assert.equal(result.disputedShipmentCount, 1);
  assert.equal(result.disputeCents, 23_395);
  assert.equal(result.disputedRows[0].rate.reference, 'Card "B"');
  assert.deepEqual(
    result.unratedRows.map((row) => row.id),
    ["X2"],
  );
});

test("the latest applicable lane rate applies from its effective date and later rates still take precedence", () => {
  const batch = importReviewBatch({
    ...singleImport,
    shipmentsCsv: `${singleImport.shipmentsCsv}\nX2,SYD-MEL,2026-11-08,Fuel,92.00\nX3,SYD-MEL,2026-11-09,Fuel,92.00\nX4,OTHER,2026-11-08,Fuel,92.00`,
    ratesCsv: `${singleImport.ratesCsv}\nSYD-MEL,Fuel,91.00,2026-11-09\nOTHER,Fuel,90,2026-11-01`,
  });
  const rate = {
    lane: "syd-mel",
    chargeType: "fuel",
    amountCents: 9_200,
    effectiveFrom: "2026-11-08",
  };
  const result = previewRateRevision(batch, rate);
  assert.deepEqual(
    result.affectedRows.map((row) => row.id),
    ["X2"],
  );
  assert.equal(result.current.disputeCents, 700);
  assert.equal(result.preview.disputeCents, 500);
  assert.deepEqual(
    batch.rates.map((row) => row.amountCents),
    [9_000, 9_100, 9_000],
  );
  assert.equal(
    applyRateRevision(applyRateRevision(batch, rate), {
      ...rate,
      amountCents: 9_150,
    }).rates.length,
    4,
  );
});

test("a newly rated row is visible in the dispute delta and distinct from the comparable estimate", () => {
  const batch = importReviewBatch({
    ...singleImport,
    shipmentsCsv: `${singleImport.shipmentsCsv}\nX2,OTHER,2026-11-08,Fuel,92.00`,
  });
  const rate = {
    lane: "OTHER",
    chargeType: "Fuel",
    amountCents: 9_000,
    effectiveFrom: "2026-11-08",
  };
  const result = previewRateRevision(batch, rate);
  assert.equal(result.current.unratedRows.length, 1);
  assert.equal(result.preview.unratedRows.length, 0);
  assert.equal(result.current.disputeCents, 200);
  assert.equal(result.preview.disputeCents, 400);
  assert.equal(result.disputeDeltaCents, 200);
  assert.equal(result.estimatedEffectCents, 0);
  assert.equal(result.affectedRows[0].currentExpectedCents, null);
  assert.equal(result.affectedRows[0].previewExpectedCents, 9_000);
});

test("invalid imports fail with a validation error and identify the offending evidence", () => {
  assert.throws(() => importReviewBatch({ ...singleImport, carrier: "" }), {
    name: ReviewValidationError.name,
    message: /Carrier/,
  });
  assert.throws(
    () =>
      importReviewBatch({
        ...singleImport,
        shipmentsCsv: singleImport.shipmentsCsv.replace(
          "Billed amount",
          "Price",
        ),
      }),
    /Shipments CSV requires a column named Billed amount/,
  );
  assert.throws(
    () =>
      importReviewBatch({
        ...singleImport,
        shipmentsCsv: singleImport.shipmentsCsv.replace(
          "2026-11-07",
          "2026-02-30",
        ),
      }),
    /Shipment row 1 date/,
  );
  assert.throws(
    () =>
      importReviewBatch({
        ...singleImport,
        shipmentsCsv: singleImport.shipmentsCsv.replace("92.00", "92.007"),
      }),
    /Shipments CSV record 2 billed amount/,
  );
  assert.throws(
    () =>
      importReviewBatch({
        ...singleImport,
        ratesCsv: `${singleImport.ratesCsv}\nSYD-MEL,fuel,9.00,2026-11-01`,
      }),
    /Rate row 2 repeats/,
  );
  assert.throws(
    () =>
      importReviewBatch({
        ...singleImport,
        shipmentsCsv: `${singleImport.shipmentsCsv}\nX1,SYD-MEL,2026-11-07,fuel,9.00`,
      }),
    /Shipment row 2 repeats/,
  );
  assert.throws(
    () =>
      importReviewBatch({
        ...singleImport,
        ratesCsv: `${singleImport.ratesCsv}\nSYD-MEL,"Fuel`,
      }),
    /unclosed quoted field/,
  );
  const batch = importReviewBatch(singleImport);
  assert.throws(
    () =>
      validateReviewBatch({
        ...batch,
        shipments: [{ ...batch.shipments[0], billedCents: 90.1 }],
      }),
    /whole cents/,
  );
});

test("revising a rate reuses independent findings and agrees with a full review of the amended evidence", () => {
  const original = JSON.parse(
    JSON.stringify(analyzeReviewBatch(northlineExample)),
  );
  const result = previewRateRevision(
    northlineExample,
    northlineExampleRevision,
    original,
  );
  assert.deepEqual(
    result.preview,
    analyzeReviewBatch(
      applyRateRevision(northlineExample, northlineExampleRevision),
    ),
  );
  assert.equal(result.preview.matchedRows[2], original.matchedRows[2]);
  assert.notEqual(result.preview.matchedRows[0], original.matchedRows[0]);
  const later = { ...northlineExampleRevision, effectiveFrom: "2026-12-01" };
  assert.deepEqual(
    previewRateRevision(northlineExample, later, original).preview,
    original,
  );
});
