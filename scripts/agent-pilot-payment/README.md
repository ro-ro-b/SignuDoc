# Test-only A$18 agent catalogue payment adapter

`payment.mjs` is a reusable Node/Next-server adapter, not a stand-alone payment command. It uses the existing SignuDoc Stripe sandbox configuration only; it never exposes a configuration value and rejects live or publishable keys.

## Required authority and storage

Call `pay` only after `verifyFinalAcceptance(finalAcceptanceEventHash, runId, catalogueJobId)` independently proves the **final buyer acceptance** is on the pinned chain. Earlier `order-accepted` is never payment authority. The transcript must bind one `runId`, the fixed `catalogue-100` job, immutable terms and delivery hashes, exactly `1800` and `aud`.

The caller supplies a database journal with `reserve`, `attachIntent` and `verified`. `reserve` must atomically insert **before** the Stripe POST, return an ISO `reserved_at`, use `UNIQUE(run_id,catalogue_job_id)`, preserve the final-acceptance/terms/delivery/amount binding, and conflict on a different valid transcript for the same run. A reservation with no saved PaymentIntent expires after 23 hours and is held for reconciliation. This is the durable replay boundary, not Stripe's idempotency retention.

## API

```js
await availability({ env, workspaceId, stripeAccountId, send });
await pay({
  transcript,
  journal,
  verifyFinalAcceptance,
  workspaceId,
  stripeAccountId,
  env,
  send,
});
```

By default the adapter uses the agreement merchant’s workspace, account and test key. To use a separate test merchant for the catalogue, set all four server-side variables for the hosted Sandbox deployment.

| Variable | Value |
|---|---|
| `SIGNUDOC_AGENT_PILOT_STRIPE_TEST_WORKSPACE_ID` | The workspace ID of the owner submitting the catalogue settlement |
| `SIGNUDOC_AGENT_PILOT_STRIPE_TEST_ACCOUNT_ID` | The dedicated Stripe sandbox account ID |
| `SIGNUDOC_AGENT_PILOT_STRIPE_TEST_KEY` | A protected test credential for that account, including Stripe’s claimable sandbox key format |
| `SIGNUDOC_AGENT_PILOT_STRIPE_TEST_RUN_ID` | The exact run ID from `public/agent-pilot/run.json` |

Settlement checks the merchant account directly with Stripe before creating the PaymentIntent. An incomplete catalogue binding or a different run prevents settlement. The original run and job identify the payment journal across workspaces. A repeated check uses the journal’s original PaymentIntent. Stripe’s claimable sandbox expires on the date supplied during provisioning unless claimed.

`pay` uses only Stripe's `pm_card_visa` test method and a deterministic idempotency key. It independently GETs the resulting PaymentIntent and matching Charge; both must be test-mode, and the charge must be succeeded, paid, captured, undisputed and unrefunded for exactly A$18. It emits no second proof—only the verified provider identifiers for the protocol lane.

Run focused tests:

```sh
node --test scripts/agent-pilot-payment/payment.test.mjs
```
