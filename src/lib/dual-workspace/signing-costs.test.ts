import assert from "node:assert/strict";
import { test } from "node:test";
import { signingEstimates } from "./signing-costs.ts";

const rate = {
  total_fee: "0.01",
  total_fee_wei: "5079210284384983787",
  token_price: "0.00196881",
};

test("one, two and ten signers each incur one creation surcharge and one final seal", () => {
  const estimates = signingEstimates(rate);
  assert.ok(estimates);
  assert.deepEqual(estimates[0], {
    signers: 1,
    usd: "0.04",
    tokens: "20.32",
    issueUsd: "0.02",
    signaturesUsd: "0.01",
    sealUsd: "0.01",
  });
  assert.equal(estimates[1].usd, "0.05");
  assert.equal(estimates[9].usd, "0.13");
});

test("the total follows the current network rate including a dynamic fee", () => {
  const estimate = signingEstimates({
    ...rate,
    total_fee: "0.015",
    total_fee_wei: "7500000000000000000",
    token_price: "0.002",
  });
  assert.equal(estimate?.[0].usd, "0.055");
  assert.equal(estimate?.[0].tokens, "27.50");
});

test("missing, negative, zero or malformed rates never produce a price", () => {
  for (const value of [
    null,
    {},
    { ...rate, token_price: "0" },
    { ...rate, total_fee: "-0.01" },
    { ...rate, total_fee_wei: "abc" },
  ]) {
    assert.equal(signingEstimates(value), null);
  }
});
