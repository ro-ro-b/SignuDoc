import assert from "node:assert/strict";
import test from "node:test";
import { settlementMerchant } from "./config.ts";

const bound = {
  SIGNUDOC_AGENT_SETTLEMENT_TEST_WORKSPACE_ID: "workspace-test-only",
  SIGNUDOC_AGENT_SETTLEMENT_TEST_JOB_ID: "3c5fa972-4da5-4ced-80aa-bc3a09c8da8c",
  SIGNUDOC_AGENT_SETTLEMENT_TEST_ACCOUNT_ID: "acct_TestMerchantOnly",
  SIGNUDOC_AGENT_SETTLEMENT_TEST_KEY: "rkcs_test_123456789012",
};

test("settlement merchant requires a complete separate test binding", () => {
  assert.deepEqual(settlementMerchant(bound), {
    workspaceId: bound.SIGNUDOC_AGENT_SETTLEMENT_TEST_WORKSPACE_ID,
    jobId: bound.SIGNUDOC_AGENT_SETTLEMENT_TEST_JOB_ID,
    accountId: bound.SIGNUDOC_AGENT_SETTLEMENT_TEST_ACCOUNT_ID,
    key: bound.SIGNUDOC_AGENT_SETTLEMENT_TEST_KEY,
  });
  assert.equal(
    settlementMerchant({
      ...bound,
      SIGNUDOC_AGENT_SETTLEMENT_TEST_KEY: "sk_live_123456789012",
    }),
    null,
  );
  assert.equal(
    settlementMerchant({
      ...bound,
      SIGNUDOC_AGENT_SETTLEMENT_TEST_JOB_ID: "catalogue-100",
    }),
    null,
  );
  assert.equal(
    settlementMerchant({
      SIGNUDOC_STRIPE_TEST_KEY: bound.SIGNUDOC_AGENT_SETTLEMENT_TEST_KEY,
    }),
    null,
  );
});
