export const pilotNames = [
  "SIGNUDOC_AGENT_PILOT_STRIPE_TEST_WORKSPACE_ID",
  "SIGNUDOC_AGENT_PILOT_STRIPE_TEST_ACCOUNT_ID",
  "SIGNUDOC_AGENT_PILOT_STRIPE_TEST_KEY",
  "SIGNUDOC_AGENT_PILOT_STRIPE_TEST_RUN_ID",
];

// Claimable Sandbox restricted keys are deliberately supported only by this
// catalogue-payment adapter, not by the ordinary agreement merchant.
export const pilotTestKey = (value) =>
  /^(?:(?:sk|rk)_test_|rkcs_test_)[A-Za-z0-9]{12,}$/.test(value ?? "");

/** A scoped binding is either complete and exact, or unusable; never partial. */
export function pilotBinding(env = process.env, runId) {
  const supplied = pilotNames.some((name) => env[name] !== undefined);
  if (!supplied) return { supplied: false, merchant: null };
  const workspace = env.SIGNUDOC_AGENT_PILOT_STRIPE_TEST_WORKSPACE_ID,
    account = env.SIGNUDOC_AGENT_PILOT_STRIPE_TEST_ACCOUNT_ID,
    key = env.SIGNUDOC_AGENT_PILOT_STRIPE_TEST_KEY,
    boundRun = env.SIGNUDOC_AGENT_PILOT_STRIPE_TEST_RUN_ID;
  if (
    !workspace ||
    !/^acct_[A-Za-z0-9]+$/.test(account ?? "") ||
    !pilotTestKey(key) ||
    !boundRun ||
    (runId && boundRun !== runId)
  )
    return { supplied: true, merchant: null };
  return {
    supplied: true,
    merchant: { workspace, account, key, runId: boundRun, pilot: true },
  };
}
