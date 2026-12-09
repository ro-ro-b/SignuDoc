import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { stripe, API_VERSION } from "./stripe.ts";
export function stripeFixture(workspace: string) {
  const key = "rk_test_fixtureOnly123456",
    account = "acct_123Fixture";
  const state = {
    account,
    live: false,
    paid: false,
    refund: false,
    otherIntent: false,
    wrongAmount: false,
    drop: false,
    legacyRequests: 0,
    listRequests: 0,
    listedSessions: [] as unknown[],
    legacyErrorType: "invalid_request_error",
    creates: 0,
    logical: 0,
    reads: 0,
    checkoutUrl: "",
    checkoutPath: "/c/pay/",
    paymentMethodTypes: ["card"],
    params: new URLSearchParams(),
    key: "",
  };
  const suffix = randomUUID().replaceAll("-", "");
  const provider = stripe(
    { workspace, account, key, app: "https://signudoc.example.test" },
    async (input, opts) => {
      const url = new URL(String(input)),
        headers = new Headers(opts?.headers);
      assert.equal(url.origin, "https://api.stripe.com");
      assert.equal(headers.get("authorization"), "Bearer " + key);
      assert.equal(headers.get("Stripe-Version"), API_VERSION);
      assert.equal(opts?.redirect, "error");
      assert.ok(opts?.signal);
      if (url.pathname === "/v1/account")
        return Response.json({ object: "account", id: state.account });
      const sessionId = "cs_test_" + suffix,
        intentId = "pi_" + suffix;
      if (url.pathname === "/v1/checkout/sessions" && opts?.method === "GET") {
        state.listRequests++;
        return Response.json({
          object: "list",
          url: url.pathname,
          has_more: false,
          data: state.listedSessions,
        });
      }
      if (opts?.method === "POST") {
        assert.equal(url.pathname, "/v1/checkout/sessions");
        const params = new URLSearchParams(String(opts.body));
        if (params.has("payment_method_types[0]")) {
          state.legacyRequests++;
          assert.equal(
            headers.get("Idempotency-Key"),
            "signudoc-test-payment-v1-" + params.get("client_reference_id"),
          );
          return Response.json(
            {
              error: {
                type: state.legacyErrorType,
                param: "payment_method_types",
              },
            },
            { status: 400 },
          );
        }
        state.creates++;
        const idempotency = headers.get("Idempotency-Key")!;
        if (state.key) {
          assert.equal(state.key, idempotency);
          assert.equal(state.params.toString(), String(opts.body));
        } else {
          state.logical++;
          state.key = idempotency;
          state.params = new URLSearchParams(String(opts.body));
        }
        if (state.drop) {
          state.drop = false;
          throw new TypeError("Fixture lost creation acknowledgement");
        }
      } else state.reads++;
      const b = state.params,
        metadata = {
          payment_id: b.get("metadata[payment_id]"),
          purpose_sha256: b.get("metadata[purpose_sha256]"),
        };
      const amount = Number(b.get("line_items[0][price_data][unit_amount]")),
        currency = b.get("line_items[0][price_data][currency]");
      if (url.pathname === "/v1/payment_intents/" + intentId) {
        assert.equal(url.searchParams.get("expand[]"), "latest_charge");
        return Response.json({
          object: "payment_intent",
          id: state.otherIntent ? "pi_Other" : intentId,
          livemode: state.live,
          status: state.paid ? "succeeded" : "processing",
          amount,
          amount_received: state.wrongAmount ? 1 : amount,
          currency,
          metadata,
          latest_charge: {
            id: "ch_Synthetic",
            object: "charge",
            livemode: state.live,
            status: "succeeded",
            payment_intent: intentId,
            currency,
            amount,
            amount_captured: amount,
            amount_refunded: state.refund ? amount : 0,
            paid: true,
            captured: true,
            refunded: state.refund,
            disputed: false,
          },
        });
      }
      if (opts?.method !== "POST")
        assert.equal(url.pathname, "/v1/checkout/sessions/" + sessionId);
      return Response.json({
        id: sessionId,
        object: "checkout.session",
        livemode: state.live,
        mode: "payment",
        payment_method_types: state.paymentMethodTypes,
        status: state.paid ? "complete" : "open",
        payment_status: state.paid ? "paid" : "unpaid",
        client_reference_id: b.get("client_reference_id"),
        currency,
        amount_subtotal: amount,
        amount_total: amount,
        customer_email: b.get("customer_email"),
        customer_details: state.paid
          ? { email: b.get("customer_email") }
          : null,
        payment_intent: state.paid ? intentId : null,
        metadata,
        url: state.paid
          ? null
          : state.checkoutUrl ||
            "https://checkout.stripe.com" +
              state.checkoutPath +
              sessionId +
              "#synthetic",
        success_url: b.get("success_url"),
        cancel_url: b.get("cancel_url"),
      });
    },
  );
  return { state, provider };
}
