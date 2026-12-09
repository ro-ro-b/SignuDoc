import assert from "node:assert/strict";
import { test } from "node:test";
import { checkoutKey, settings, stripe, testKey } from "./stripe.ts";
import { stripeFixture } from "./stripe.fixture.ts";
const env = {
  SIGNUDOC_STRIPE_TEST_WORKSPACE_ID: "demo",
  SIGNUDOC_STRIPE_TEST_ACCOUNT_ID: "acct_Demo",
  SIGNUDOC_STRIPE_TEST_KEY: "rk_test_example123456",
  APP_URL: "https://agreements.example",
};
test("only test restricted and secret credentials can enable the bound account", () => {
  assert.ok(settings(env));
  for (const k of [
    "rk_live_example123456",
    "sk_live_example123456",
    "pk_test_example123456",
    "",
    "rk_test_x",
  ]) {
    assert.equal(testKey(k), false);
    assert.equal(settings({ ...env, SIGNUDOC_STRIPE_TEST_KEY: k }), null);
  }
  assert.equal(testKey("sk_test_example123456"), true);
  assert.equal(settings({ ...env, APP_URL: "https://user@bad.example" }), null);
  assert.throws(() =>
    stripe({
      workspace: "demo",
      account: "acct_Demo",
      key: "sk_live_example123456",
      app: "https://example.test",
    }),
  );
});
test("Checkout rejects live readback, a different checkout destination, and incomplete payment", async () => {
  const { state, provider } = stripeFixture("demo"),
    t = {
      id: "pay-fixture",
      amount: 650,
      currency: "usd",
      email: "payer@example.test",
      returnUrl: "https://signudoc.example.test/payments/abc",
      metadata: { payment_id: "pay-fixture", purpose_sha256: "abcd" },
    };
  const id = await provider.create(t, checkoutKey(t.id)),
    s = await provider.session(id, t);
  await assert.rejects(provider.receipt(s, t));
  state.live = true;
  await assert.rejects(provider.session(id, t));
  state.live = false;
  state.checkoutUrl = "https://other.example/checkout";
  await assert.rejects(provider.session(id, t));
  await assert.rejects(provider.session("cs_live_x", t));
});

test("Endive Checkout requests card only and verifies the eligible methods in the response", async () => {
  const { state, provider } = stripeFixture("demo");
  const target = {
    id: "pay-card-only",
    amount: 1950,
    currency: "aud",
    email: "payer@example.test",
    returnUrl: "https://signudoc.example.test/payments/pay-card-only",
    metadata: { payment_id: "pay-card-only", purpose_sha256: "abcd" },
  };
  const id = await provider.create(target, checkoutKey(target.id));
  assert.deepEqual(
    [...state.params].filter(([name]) => name.includes("payment_method_types")),
    [["allowed_payment_method_types[0]", "card"]],
  );
  for (const methods of [[], ["card", "link"], ["link"]]) {
    state.paymentMethodTypes = methods;
    await assert.rejects(provider.session(id, target), /exact test payment/);
  }
});

const legacyTarget = {
  id: "pay-recovery",
  amount: 1950,
  currency: "aud",
  email: "payer@example.test",
  returnUrl: "https://agreements.example/payments/pay-recovery",
  metadata: { payment_id: "pay-recovery", purpose_sha256: "a".repeat(64) },
};
const legacySession = {
  object: "checkout.session",
  id: "cs_test_Legacy",
  livemode: false,
  mode: "payment",
  payment_method_types: ["card"],
  status: "open",
  payment_status: "unpaid",
  client_reference_id: legacyTarget.id,
  currency: legacyTarget.currency,
  amount_total: legacyTarget.amount,
  amount_subtotal: legacyTarget.amount,
  customer_email: legacyTarget.email,
  customer_details: null,
  payment_intent: null,
  metadata: legacyTarget.metadata,
  url: "https://checkout.stripe.com/c/pay/cs_test_Legacy",
  success_url: legacyTarget.returnUrl,
  cancel_url: legacyTarget.returnUrl,
};
const unrelated = {
  object: "checkout.session",
  id: "cs_test_Other",
  livemode: false,
  client_reference_id: null,
  metadata: {},
};
const rejectLegacy = () =>
  Response.json(
    { error: { type: "invalid_request_error", param: "payment_method_types" } },
    { status: 400 },
  );
const page = (data: unknown[], has_more = false) =>
  Response.json({
    object: "list",
    url: "/v1/checkout/sessions",
    has_more,
    data,
  });

function legacyScript(...responses: Response[]) {
  const requests: { url: URL; init?: RequestInit }[] = [];
  const provider = stripe(settings(env)!, async (input, init) => {
    requests.push({ url: new URL(String(input)), init });
    const res = responses.shift();
    if (!res) throw new Error("unexpected fixture request");
    return res;
  });
  return { recover: () => provider.recoverLegacy(legacyTarget), requests };
}

test("Checkout accepts both Stripe redirect paths only for the exact test Session", async () => {
  const { state, provider } = stripeFixture("demo");
  const id = await provider.create(legacyTarget, checkoutKey(legacyTarget.id));
  for (const path of ["/c/pay/", "/g/pay/"]) {
    state.checkoutUrl = "https://checkout.stripe.com" + path + id + "#fixture";
    assert.equal(
      (await provider.session(id, legacyTarget)).url,
      state.checkoutUrl,
    );
    state.checkoutUrl = "https://checkout.stripe.com" + path + "cs_test_Other";
    await assert.rejects(
      provider.session(id, legacyTarget),
      /exact test payment/,
    );
  }
  for (const url of [
    "https://other.example/g/pay/" + id,
    "https://checkout.stripe.com/other/pay/" + id,
    "https://checkout.stripe.com/g/pay/" + id + "/extra",
    "https://user@checkout.stripe.com/g/pay/" + id,
    "http://checkout.stripe.com/g/pay/" + id,
  ]) {
    state.checkoutUrl = url;
    await assert.rejects(
      provider.session(id, legacyTarget),
      /exact test payment/,
    );
  }
});

test("legacy replay verifies the old scope and idempotency key, then searches every page for the exact Session", async () => {
  const { recover, requests } = legacyScript(
    rejectLegacy(),
    page([unrelated], true),
    page([legacySession]),
  );
  assert.equal(await recover(), legacySession.id);
  assert.deepEqual(
    requests.map((r) => r.init?.method),
    ["POST", "GET", "GET"],
  );
  const post = requests[0]!;
  const headers = new Headers(post.init?.headers);
  assert.equal(
    headers.get("Idempotency-Key"),
    "signudoc-test-payment-v1-" + legacyTarget.id,
  );
  assert.equal(headers.get("Stripe-Version"), "2026-10-28.endive");
  assert.equal(post.url.href, "https://api.stripe.com/v1/checkout/sessions");
  assert.deepEqual(
    Object.fromEntries(new URLSearchParams(String(post.init?.body))),
    {
      mode: "payment",
      "adaptive_pricing[enabled]": "false",
      client_reference_id: legacyTarget.id,
      success_url: legacyTarget.returnUrl,
      cancel_url: legacyTarget.returnUrl,
      customer_email: legacyTarget.email,
      "payment_method_types[0]": "card",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "aud",
      "line_items[0][price_data][unit_amount]": "1950",
      "line_items[0][price_data][product_data][name]":
        "Signed agreement payment (test)",
      "metadata[payment_id]": legacyTarget.id,
      "payment_intent_data[metadata][payment_id]": legacyTarget.id,
      "metadata[purpose_sha256]": legacyTarget.metadata.purpose_sha256,
      "payment_intent_data[metadata][purpose_sha256]":
        legacyTarget.metadata.purpose_sha256,
    },
  );
  assert.equal(requests[1]!.url.search, "?limit=100");
  assert.equal(
    requests[2]!.url.search,
    "?limit=100&starting_after=cs_test_Other",
  );
  const cached = legacyScript(Response.json(legacySession));
  assert.equal(await cached.recover(), legacySession.id);
  assert.equal(cached.requests.length, 1);
  const noMatch = legacyScript(rejectLegacy(), page([unrelated]));
  assert.equal(await noMatch.recover(), null);
});

test("legacy recovery holds uncertain replays, incomplete scans, conflicting bindings and duplicate matches", async () => {
  for (const response of [
    Response.json(
      { error: { type: "idempotency_error", param: "payment_method_types" } },
      { status: 400 },
    ),
    Response.json(
      { error: { type: "invalid_request_error", param: "customer_email" } },
      { status: 400 },
    ),
    Response.json(
      {
        error: { type: "invalid_request_error", param: "payment_method_types" },
      },
      { status: 500 },
    ),
    Response.json({ ...legacySession, amount_total: 1949 }),
    new Response("unreadable", { status: 400 }),
  ]) {
    const candidate = legacyScript(response);
    await assert.rejects(candidate.recover());
    assert.equal(candidate.requests.length, 1);
  }
  for (const pages of [
    [new Response(null, { status: 403 })],
    [page([], true)],
    [page([unrelated], true), page([])],
    [page([unrelated], true), page([unrelated])],
    [page([{ ...unrelated, metadata: undefined }])],
    [page([{ ...unrelated, livemode: true }])],
    [page([{ ...unrelated, metadata: legacyTarget.metadata }])],
    [page([{ ...legacySession, amount_total: 1 }])],
    [page([legacySession], true), new Response(null, { status: 500 })],
    [
      page([
        legacySession,
        { ...legacySession, id: "cs_test_Second", url: null },
      ]),
    ],
    Array.from({ length: 5 }, (_, i) =>
      page([{ ...unrelated, id: "cs_test_Row" + i }], true),
    ),
  ]) {
    const attempt = legacyScript(rejectLegacy(), ...pages);
    await assert.rejects(attempt.recover());
    assert.equal(attempt.requests.length, 1 + pages.length);
    assert.equal(
      attempt.requests.filter((r) => r.init?.method === "POST").length,
      1,
    );
  }
});
