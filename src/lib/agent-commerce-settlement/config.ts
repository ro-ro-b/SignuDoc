/** Strict, job-scoped Stripe TEST configuration.  The ordinary agreement and
 * catalogue-pilot environment variables are intentionally not considered. */
export type SettlementMerchant = {
  workspaceId: string;
  jobId: string;
  accountId: string;
  key: string;
};

const testKey = (value: string) =>
  /^(?:rkcs|rk)_test_[A-Za-z0-9]{12,}$/.test(value);
const uuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    value,
  );

export function settlementMerchant(
  env: Record<string, string | undefined> = process.env,
): SettlementMerchant | null {
  const workspaceId = env.SIGNUDOC_AGENT_SETTLEMENT_TEST_WORKSPACE_ID;
  const jobId = env.SIGNUDOC_AGENT_SETTLEMENT_TEST_JOB_ID;
  const accountId = env.SIGNUDOC_AGENT_SETTLEMENT_TEST_ACCOUNT_ID;
  const key = env.SIGNUDOC_AGENT_SETTLEMENT_TEST_KEY;
  if (!workspaceId || !jobId || !accountId || !key) return null;
  if (!uuid(jobId) || !/^acct_[A-Za-z0-9]+$/.test(accountId) || !testKey(key))
    return null;
  return { workspaceId, jobId, accountId, key };
}
