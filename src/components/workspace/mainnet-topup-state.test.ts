import assert from "node:assert/strict";
import test from "node:test";

import {
  mainnetTopupStorageKey,
  readStoredTopup,
  readTopupState,
  topupReference,
  topupStateLabel,
} from "./mainnet-topup-state.ts";

const target = {
  id: "topup-1",
  organizationId: "organization-1",
  usdAmountCents: 1_000,
};

test("the tab stores only the exact top-up reference scoped to the current product and organization", () => {
  const quote = {
    ...target,
    checkoutUrl: "https://checkout.stripe.com",
    expiresAt: 123,
  };
  assert.deepEqual(topupReference(quote), target);
  assert.deepEqual(
    readStoredTopup(JSON.stringify(quote), target.organizationId),
    target,
  );
  assert.equal(readStoredTopup(JSON.stringify(quote), "other-org"), null);
  assert.equal(
    readStoredTopup(
      JSON.stringify({ ...target, usdAmountCents: 999 }),
      target.organizationId,
    ),
    null,
  );
  assert.equal(readStoredTopup("bad JSON", target.organizationId), null);
  assert.notEqual(
    mainnetTopupStorageKey("agents", target.organizationId),
    mainnetTopupStorageKey("issuance", target.organizationId),
  );
  assert.notEqual(
    mainnetTopupStorageKey("agents", target.organizationId),
    mainnetTopupStorageKey("agents", "other-org"),
  );
});

test("top-up status requires an exact ID, organization and USD amount", () => {
  const topup = { ...target, state: "quoted", expiresAt: 1_800_000_000_000 };
  assert.deepEqual(readTopupState({ topup }, target), {
    state: "quoted",
    expiresAt: 1_800_000_000_000,
    paidAt: null,
    depositedAt: null,
  });
  for (const mismatch of [
    { id: "topup-2" },
    { organizationId: "organization-2" },
    { usdAmountCents: 1001 },
    { state: "<script>" },
  ]) {
    assert.equal(
      readTopupState({ topup: { ...topup, ...mismatch } }, target),
      null,
    );
  }
});

test("provider timestamps are required for historic payment or credit confirmation", () => {
  const refunded = readTopupState(
    {
      topup: {
        ...target,
        state: "Refund_Pending",
        paidAt: 1_800_000_000_000,
        depositedAt: 1_800_000_001_000,
      },
    },
    target,
  );
  assert.ok(refunded);
  assert.equal(topupStateLabel(refunded, 1_800_000_002_000), "Refund pending");
  assert.equal(refunded.paidAt, 1_800_000_000_000);
  assert.equal(refunded.depositedAt, 1_800_000_001_000);

  const incomplete = readTopupState(
    {
      topup: {
        ...target,
        state: "completed",
        paidAt: "invalid",
        depositedAt: -1,
      },
    },
    target,
  );
  assert.ok(incomplete);
  assert.equal(
    topupStateLabel(incomplete, 1_800_000_002_000),
    "Credit confirmation unavailable",
  );
  assert.equal(incomplete.paidAt, null);
  assert.equal(incomplete.depositedAt, null);
  assert.equal(
    topupStateLabel(
      { ...incomplete, depositedAt: 1_800_000_001_000 },
      1_800_000_002_000,
    ),
    "Credit confirmed",
  );
});

test("quoted status distinguishes active or expired quotes only with expiry evidence", () => {
  const quote = {
    state: "quoted",
    expiresAt: 1_800_000_000_000,
    paidAt: null,
    depositedAt: null,
  };
  assert.equal(topupStateLabel(quote, 1_799_999_999_999), "Awaiting payment");
  assert.equal(topupStateLabel(quote, 1_800_000_000_000), "Quote expired");
  assert.equal(
    topupStateLabel({ ...quote, expiresAt: null }, 1_800_000_000_000),
    "Quote issued",
  );
});
