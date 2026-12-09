import assert from "node:assert/strict";
import test from "node:test";
import {
  AMOUNT,
  availability,
  configuration,
  finalAcceptance,
  pay,
  pilotTestKey,
} from "./payment.mjs";

const hash = "a".repeat(64),
  terms = "b".repeat(64),
  delivery = "c".repeat(64);
const transcript = () => ({
  schema: "signudoc-agent-catalogue-payment-acceptance-v1",
  runId: "run-1",
  catalogueJobId: "catalogue-100",
  amount: 1800,
  currency: "aud",
  finalAcceptanceEventHash: hash,
  termsHash: terms,
  deliveryHash: delivery,
});
const env = {
  SIGNUDOC_STRIPE_TEST_WORKSPACE_ID: "workspace-1",
  SIGNUDOC_STRIPE_TEST_ACCOUNT_ID: "acct_test",
  SIGNUDOC_STRIPE_TEST_KEY: "sk_test_abcdefghijklmnop",
};
const pilotEnv = {
  ...env,
  SIGNUDOC_AGENT_PILOT_STRIPE_TEST_WORKSPACE_ID: "first-quote-studio",
  SIGNUDOC_AGENT_PILOT_STRIPE_TEST_ACCOUNT_ID: "acct_claimable",
  SIGNUDOC_AGENT_PILOT_STRIPE_TEST_KEY: "rkcs_test_abcdefghijklmnop",
  SIGNUDOC_AGENT_PILOT_STRIPE_TEST_RUN_ID: "run-1",
};
function provider(calls, account = "acct_test") {
  return async (url, init) => {
    calls.push({ url, init });
    const parsed = new URL(url),
      path = parsed.pathname,
      metadata = {
        run_id: "run-1",
        catalogue_job_id: "catalogue-100",
        final_acceptance_event_hash: hash,
        terms_hash: terms,
        delivery_hash: delivery,
        amount: "1800",
        currency: "aud",
      };
    const charge = {
      object: "charge",
      id: "ch_test",
      livemode: false,
      status: "succeeded",
      payment_method: "pm_card_visa",
      paid: true,
      captured: true,
      refunded: false,
      disputed: false,
      amount: AMOUNT,
      amount_captured: AMOUNT,
      amount_refunded: 0,
      currency: "aud",
      payment_intent: "pi_test",
    };
    const json =
      path === "/v1/account"
        ? { object: "account", id: account }
        : path === "/v1/payment_intents" && parsed.searchParams.has("limit")
          ? { object: "list", has_more: false, data: [] }
        : path === "/v1/payment_intents"
          ? { object: "payment_intent", id: "pi_test", livemode: false }
          : path.startsWith("/v1/payment_intents/")
            ? {
                object: "payment_intent",
                id: "pi_test",
                livemode: false,
                status: "succeeded",
                payment_method: "pm_card_visa",
                amount: AMOUNT,
                amount_received: AMOUNT,
                currency: "aud",
                metadata,
                latest_charge: "ch_test",
              }
            : parsed.searchParams.has("payment_intent")
              ? { object: "list", has_more: false, data: [charge] }
              : path === "/v1/charges" && parsed.searchParams.has("limit")
                ? { object: "list", has_more: false, data: [] }
                : charge;
    return new Response(JSON.stringify(json));
  };
}
function journal() {
  let row;
  return {
    reserve: async (incoming) => {
      if (
        row &&
        Object.keys(incoming).some((key) => row[key] !== incoming[key])
      )
        throw new Error("conflict");
      return (row ??= { ...incoming, reserved_at: new Date().toISOString() });
    },
    attachIntent: async (x) => {
      row.payment_intent_id = x.payment_intent_id;
    },
    verified: async (x) => {
      Object.assign(row, x, { state: "verified" });
    },
  };
}
function recoveryProvider(calls, { legacy = "rejected" } = {}) {
  const base = provider(calls, "acct_claimable");
  return async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname !== "/v1/payment_intents" || init.method !== "POST")
      return base(url, init);
    calls.push({ url, init });
    const fields = new URLSearchParams(init.body);
    if (
      fields.has("allowed_payment_method_types[0]") &&
      init.headers["Idempotency-Key"].startsWith("signudoc-agent-pilot-v1-")
    )
      return new Response(
        JSON.stringify({ error: { type: "idempotency_error" } }),
        { status: 400 },
      );
    if (fields.has("payment_method_types[]")) {
      if (legacy === "intent")
        return new Response(
          JSON.stringify({ object: "payment_intent", id: "pi_test", livemode: false }),
        );
      return new Response(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message:
              legacy === "wrong-message"
                ? "payment_method_types is unsupported"
                : "The `payment_method_types` parameter is no longer supported. See the Dashboard for details.",
          },
        }),
        { status: 400 },
      );
    }
    assert.match(init.headers["Idempotency-Key"], /^signudoc-agent-pilot-v2-/);
    return new Response(
      JSON.stringify({ object: "payment_intent", id: "pi_test", livemode: false }),
    );
  };
}
test("rejects unverified and earlier acceptance", async () => {
  await assert.rejects(
    finalAcceptance(
      { ...transcript(), catalogueJobId: "earlier-order-accepted" },
      async () => true,
    ),
  );
  await assert.rejects(
    finalAcceptance(transcript(), async () => false),
    /not been independently verified/,
  );
});
test("checks bound test account with GET only", async () => {
  const calls = [];
  assert.deepEqual(
    await availability({
      env,
      workspaceId: "workspace-1",
      stripeAccountId: "acct_test",
      send: provider(calls),
    }),
    { available: true, provider: "stripe-test", livemode: false },
  );
  assert.equal(calls[0].init.method, "GET");
});
test("uses a complete, exact-run claimable Sandbox override without changing the legacy merchant", () => {
  assert.equal(
    pilotTestKey(pilotEnv.SIGNUDOC_AGENT_PILOT_STRIPE_TEST_KEY),
    true,
  );
  assert.equal(pilotTestKey("rkcs_live_abcdefghijklmnop"), false);
  assert.deepEqual(
    configuration(pilotEnv, {
      workspaceId: "first-quote-studio",
      stripeAccountId: "acct_claimable",
      runId: "run-1",
    }),
    {
      workspace: "first-quote-studio",
      account: "acct_claimable",
      key: "rkcs_test_abcdefghijklmnop",
      runId: "run-1",
      pilot: true,
    },
  );
  assert.throws(
    () =>
      configuration(
        { ...pilotEnv, SIGNUDOC_AGENT_PILOT_STRIPE_TEST_RUN_ID: "other-run" },
        { runId: "run-1" },
      ),
    /exact run binding/,
  );
  assert.throws(
    () =>
      configuration(
        {
          ...env,
          SIGNUDOC_AGENT_PILOT_STRIPE_TEST_KEY: "rkcs_test_abcdefghijklmnop",
        },
        { runId: "run-1" },
      ),
    /complete test-only workspace, account, and exact run binding/,
  );
  assert.equal(configuration(env).pilot, false);
});
test("reads the exact account with the unmodified claimable Sandbox key", async () => {
  const calls = [];
  await availability({
    env: pilotEnv,
    workspaceId: "first-quote-studio",
    stripeAccountId: "acct_claimable",
    send: provider(calls, "acct_claimable"),
  });
  assert.equal(
    calls[0].init.headers.Authorization,
    "Bearer rkcs_test_abcdefghijklmnop",
  );
});
test("does not create a payment after an unresolved 23-hour reservation", async () => {
  const calls = [];
  await assert.rejects(
    pay({
      transcript: transcript(),
      journal: {
        reserve: async (incoming) => ({
          ...incoming,
          reserved_at: new Date(Date.now() - 23 * 60 * 60 * 1000).toISOString(),
        }),
        attachIntent: async () => {},
        verified: async () => {},
      },
      verifyFinalAcceptance: async () => true,
      workspaceId: "workspace-1",
      stripeAccountId: "acct_test",
      env,
      send: provider(calls),
    }),
    /requires reconciliation/,
  );
  assert.equal(calls.length, 0);
});
test("pre-journals, pays once, GET-verifies and replays", async () => {
  const calls = [],
    store = journal(),
    verify = async (event, run, job) =>
      event === hash && run === "run-1" && job === "catalogue-100";
  const first = await pay({
    transcript: transcript(),
    journal: store,
    verifyFinalAcceptance: verify,
    workspaceId: "workspace-1",
    stripeAccountId: "acct_test",
    env,
    send: provider(calls),
  });
  assert.equal(first.state, "paid-and-verified");
  const creation = calls.find((call) => call.init.method === "POST");
  const fields = new URLSearchParams(creation.init.body);
  assert.equal(creation.init.headers["Stripe-Version"], "2026-10-28.endive");
  assert.deepEqual(fields.getAll("allowed_payment_method_types[0]"), ["card"]);
  assert.equal(fields.has("payment_method_types[]"), false);
  assert.equal(calls.filter((x) => x.init.method === "POST").length, 1);
  const replay = await pay({
    transcript: transcript(),
    journal: store,
    verifyFinalAcceptance: verify,
    workspaceId: "workspace-1",
    stripeAccountId: "acct_test",
    env,
    send: provider(calls),
  });
  assert.equal(replay.state, "replayed-and-verified");
  assert.equal(calls.filter((x) => x.init.method === "POST").length, 1);
});
test("recovers the exact legacy pilot key only through the published rejection", async () => {
  const calls = [];
  const result = await pay({
    transcript: transcript(),
    journal: journal(),
    verifyFinalAcceptance: async () => true,
    workspaceId: "first-quote-studio",
    stripeAccountId: "acct_claimable",
    env: pilotEnv,
    send: recoveryProvider(calls),
  });
  assert.equal(result.state, "paid-and-verified");
  const posts = calls.filter((call) => call.init.method === "POST");
  assert.equal(posts.length, 3);
  assert.equal(posts[0].init.headers["Idempotency-Key"], posts[1].init.headers["Idempotency-Key"]);
  assert.notEqual(posts[1].init.headers["Idempotency-Key"], posts[2].init.headers["Idempotency-Key"]);
  assert.deepEqual(new URLSearchParams(posts[1].init.body).getAll("payment_method_types[]"), ["card"]);
  assert.deepEqual(new URLSearchParams(posts[2].init.body).getAll("allowed_payment_method_types[0]"), ["card"]);
  const scans = calls.filter((call) =>
    call.init.method === "GET" &&
    new URL(call.url).searchParams.get("limit") === "100" &&
    !new URL(call.url).searchParams.has("payment_intent"),
  );
  assert.equal(scans.length, 2);
});
test("adopts an existing intent from the exact legacy replay without v2", async () => {
  const calls = [];
  await pay({
    transcript: transcript(), journal: journal(), verifyFinalAcceptance: async () => true,
    workspaceId: "first-quote-studio", stripeAccountId: "acct_claimable", env: pilotEnv,
    send: recoveryProvider(calls, { legacy: "intent" }),
  });
  assert.equal(calls.filter((call) => call.init.method === "POST").length, 2);
});
test("fails closed when legacy replay cannot prove the published rejection", async () => {
  const calls = [];
  await assert.rejects(
    pay({
      transcript: transcript(), journal: journal(), verifyFinalAcceptance: async () => true,
      workspaceId: "first-quote-studio", stripeAccountId: "acct_claimable", env: pilotEnv,
      send: recoveryProvider(calls, { legacy: "wrong-message" }),
    }),
    /legacy Stripe recovery is incomplete or ambiguous/,
  );
  assert.equal(calls.filter((call) => call.init.method === "POST").length, 2);
});
test("will not create v2 when dedicated-account reconciliation has a stray charge", async () => {
  const calls = [];
  const send = recoveryProvider(calls);
  const withStrayCharge = async (url, init) => {
    if (new URL(url).pathname === "/v1/charges" && new URL(url).searchParams.get("limit") === "100") {
      calls.push({ url, init });
      return new Response(JSON.stringify({ object: "list", has_more: false, data: [{ id: "ch_stray" }] }));
    }
    return send(url, init);
  };
  await assert.rejects(
    pay({
      transcript: transcript(), journal: journal(), verifyFinalAcceptance: async () => true,
      workspaceId: "first-quote-studio", stripeAccountId: "acct_claimable", env: pilotEnv,
      send: withStrayCharge,
    }),
    /unrelated or ambiguous records/,
  );
  assert.equal(calls.filter((call) => call.init.method === "POST").length, 2);
});
test("keeps a newly-created intent durable when reserve returns a detached row", async () => {
  let stored;
  const detachedJournal = {
    reserve: async (incoming) => ({
      ...(stored ??= { ...incoming, reserved_at: new Date().toISOString() }),
    }),
    attachIntent: async ({ payment_intent_id }) => { stored.payment_intent_id = payment_intent_id; },
    verified: async ({ charge_id }) => { stored.charge_id = charge_id; },
  };
  const calls = [];
  await pay({
    transcript: transcript(), journal: detachedJournal, verifyFinalAcceptance: async () => true,
    workspaceId: "first-quote-studio", stripeAccountId: "acct_claimable", env: pilotEnv,
    send: recoveryProvider(calls),
  });
  assert.equal(stored.payment_intent_id, "pi_test");
  assert.equal(stored.charge_id, "ch_test");
});
test("concurrent recovery attempts use one deterministic v2 provider key", async () => {
  const calls = [], store = journal();
  await Promise.all(
    [1, 2].map(() =>
      pay({
        transcript: transcript(), journal: store, verifyFinalAcceptance: async () => true,
        workspaceId: "first-quote-studio", stripeAccountId: "acct_claimable", env: pilotEnv,
        send: recoveryProvider(calls),
      }),
    ),
  );
  const v2 = calls
    .filter((call) => call.init.method === "POST")
    .map((call) => call.init.headers["Idempotency-Key"])
    .filter((key) => key.startsWith("signudoc-agent-pilot-v2-"));
  assert.equal(v2.length, 2);
  assert.equal(new Set(v2).size, 1);
});
