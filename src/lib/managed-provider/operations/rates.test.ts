import assert from "node:assert/strict";
import { test } from "node:test";

import {
  currentRates,
  effectiveRate,
  parseRateInput,
  type ProviderRate,
} from "./rates.ts";

const NOW = Date.UTC(2026, 10, 30);

test("rate input is decimal text, a supported currency, and never backdated", () => {
  const ok = parseRateInput(
    {
      usageKind: "document_issued",
      currency: "AUD",
      unitPrice: "4.95",
      unitCost: "1.10",
    },
    NOW,
  );
  assert.deepEqual(ok, {
    ok: true,
    rate: {
      clientWorkspaceId: null,
      usageKind: "document_issued",
      currency: "AUD",
      unitPriceMinor: 495,
      unitCostMinor: 110,
      effectiveFrom: NOW,
    },
  });
  const base = {
    usageKind: "agreement_completed",
    currency: "AUD",
    unitPrice: "10",
  };
  assert.equal(parseRateInput({ ...base, unitCost: "" }, NOW).ok, true);
  for (const bad of [
    { ...base, usageKind: "seat" },
    { ...base, currency: "BTC" },
    { ...base, currency: "DUAL" },
    { ...base, unitPrice: 10 },
    { ...base, unitPrice: "10.001" },
    { ...base, unitPrice: "-1" },
    { ...base, unitCost: "abc" },
    { ...base, effectiveFrom: NOW - 1 },
    { ...base, effectiveFrom: "tomorrow" },
    { ...base, clientWorkspaceId: 7 },
  ])
    assert.equal(parseRateInput(bad, NOW).ok, false, JSON.stringify(bad));
});

test("the client's own rate wins over the default; the latest start wins within each", () => {
  const rate = (
    id: number,
    client: string | null,
    from: number,
    price: number,
  ): ProviderRate => ({
    id,
    clientWorkspaceId: client,
    usageKind: "agreement_completed",
    currency: "AUD",
    unitPriceMinor: price,
    unitCostMinor: null,
    effectiveFrom: from,
    recordedAt: from,
  });
  const rates = [
    rate(1, null, 100, 1000),
    rate(2, null, 200, 1100),
    rate(3, "a", 150, 900),
    rate(4, null, 400, 1200),
  ];
  assert.equal(effectiveRate(rates, "a", "agreement_completed", 120)?.id, 1);
  assert.equal(effectiveRate(rates, "a", "agreement_completed", 160)?.id, 3);
  assert.equal(effectiveRate(rates, "a", "agreement_completed", 450)?.id, 3);
  assert.equal(effectiveRate(rates, "b", "agreement_completed", 250)?.id, 2);
  assert.equal(effectiveRate(rates, "b", "agreement_completed", 50), null);
  assert.equal(effectiveRate(rates, "b", "document_issued", 450), null);
  assert.deepEqual(
    currentRates(rates, 300)
      .map(({ id }) => id)
      .sort(),
    [2, 3],
  );
});
