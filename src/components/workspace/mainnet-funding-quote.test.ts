import assert from "node:assert/strict";
import test from "node:test";

import {
  fundingAmountCents,
  readCardFundingQuote,
  type CardFundingQuote,
} from "./mainnet-funding-quote.ts";

test("card funding accepts USD amounts in the supported range as exact cents", () => {
  for (const [amount, cents] of [
    ["10", 1_000],
    ["10.01", 1_001],
    ["25.7", 2_570],
    ["999.99", 99_999],
    [" 1000.00 ", 100_000],
  ] as const) {
    assert.equal(fundingAmountCents(amount), cents);
  }

  for (const amount of [
    "",
    "9.99",
    "1000.01",
    "1001",
    "25.001",
    "1e2",
    "0x100",
    "-10",
  ]) {
    assert.equal(fundingAmountCents(amount), null, amount);
  }
});

const quote: CardFundingQuote = {
  checkoutUrl: "https://checkout.stripe.com/g/pay/cs_live_123ABC#checkout",
  dualAmountWei: "10000000000000000001",
  expiresAt: 1_800_000_000_000,
  feeUsdCents: 50,
  id: "quote-1",
  organizationId: "organization-1",
  usdAmountCents: 1_000,
};

test("the review uses only a quote for the requested organization and amount", () => {
  assert.deepEqual(readCardFundingQuote(quote, "organization-1", 1_000), quote);
  assert.equal(readCardFundingQuote(quote, "organization-2", 1_000), null);
  assert.equal(readCardFundingQuote(quote, "organization-1", 1_001), null);
  for (const details of [
    { dualAmountWei: "0" },
    { dualAmountWei: "-1" },
    { feeUsdCents: 0.5 },
    { expiresAt: Infinity },
    { id: "" },
  ]) {
    assert.equal(
      readCardFundingQuote({ ...quote, ...details }, "organization-1", 1_000),
      null,
    );
  }
});

test("the review accepts only complete live Stripe Checkout session URLs", () => {
  for (const checkoutUrl of [
    "javascript:alert(1)",
    "http://checkout.stripe.com/g/pay/cs_live_123ABC#checkout",
    "https://checkout.stripe.com.example/g/pay/cs_live_123ABC#checkout",
    "https://user@checkout.stripe.com/g/pay/cs_live_123ABC#checkout",
    "https://checkout.stripe.com/g/pay/cs_live_123ABC/extra#checkout",
    "https://checkout.stripe.com/#checkout",
    "https://checkout.stripe.com/g/pay/cs_test_123ABC#checkout",
    "https://checkout.stripe.com/g/pay/cs_live_123ABC",
    "https://checkout.stripe.com/g/pay/cs_live_123ABC#",
  ]) {
    assert.equal(
      readCardFundingQuote({ ...quote, checkoutUrl }, "organization-1", 1_000),
      null,
    );
  }
});
