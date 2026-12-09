import { z } from "zod";
import { canonicalJson } from "../utils/canonical-json.ts";
import { hold } from "./terms.ts";
export const API_VERSION = "2026-10-28.endive";
export const testKey = (s: string) =>
  /^(?:rk|sk)_test_[a-zA-Z0-9]{12,}$/.test(s);
export type Config = {
  workspace: string;
  account: string;
  key: string;
  app: string;
};
export function settings(
  env: Record<string, string | undefined> = process.env,
): Config | null {
  const w = env.SIGNUDOC_STRIPE_TEST_WORKSPACE_ID,
    a = env.SIGNUDOC_STRIPE_TEST_ACCOUNT_ID,
    k = env.SIGNUDOC_STRIPE_TEST_KEY,
    app = env.APP_URL;
  if (!w || !a || !/^acct_[a-zA-Z0-9]+$/.test(a) || !k || !testKey(k) || !app)
    return null;
  try {
    const u = new URL(app);
    if (
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      u.pathname !== "/" ||
      (u.protocol !== "https:" &&
        !(
          u.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
        ))
    )
      return null;
    return { workspace: w, account: a, key: k, app: u.origin };
  } catch {
    return null;
  }
}
export type Target = {
  id: string;
  amount: number;
  currency: string;
  email: string;
  returnUrl: string;
  metadata: Record<string, string>;
};
const cs = /^cs_test_[a-zA-Z0-9]+$/,
  pi = /^pi_[a-zA-Z0-9]+$/;
const session = z.object({
  object: z.literal("checkout.session"),
  id: z.string().regex(cs),
  livemode: z.literal(false),
  mode: z.literal("payment"),
  payment_method_types: z.tuple([z.literal("card")]),
  status: z.enum(["open", "complete", "expired"]),
  payment_status: z.enum(["unpaid", "paid", "no_payment_required"]),
  client_reference_id: z.string(),
  currency: z.string(),
  amount_total: z.number().int(),
  amount_subtotal: z.number().int(),
  customer_email: z.string().email(),
  customer_details: z
    .object({ email: z.string().email().nullable() })
    .nullable(),
  payment_intent: z.string().regex(pi).nullable(),
  metadata: z.record(z.string(), z.string()),
  url: z.string().nullable(),
  success_url: z.string(),
  cancel_url: z.string(),
});
type Session = z.infer<typeof session>;
const intent = z.object({
  object: z.literal("payment_intent"),
  id: z.string().regex(pi),
  livemode: z.literal(false),
  status: z.literal("succeeded"),
  amount: z.number().int(),
  amount_received: z.number().int(),
  currency: z.string(),
  metadata: z.record(z.string(), z.string()),
  latest_charge: z.object({
    id: z.string().regex(/^ch_[a-zA-Z0-9]+$/),
    object: z.literal("charge"),
    livemode: z.literal(false),
    status: z.literal("succeeded"),
    payment_intent: z.string(),
    currency: z.string(),
    amount: z.number(),
    amount_captured: z.number(),
    amount_refunded: z.literal(0),
    paid: z.literal(true),
    captured: z.literal(true),
    refunded: z.literal(false),
    disputed: z.literal(false),
  }),
});
const invalid = () => hold("Stripe did not verify the exact test payment.");
const sessionsPath = "/v1/checkout/sessions";
export const checkoutKey = (paymentId: string, recovered = false) =>
  (recovered ? "signudoc-test-payment-v2-" : "signudoc-test-payment-v1-") +
  paymentId;
const legacyRejection = z.object({
  error: z.object({
    type: z.literal("invalid_request_error"),
    param: z.literal("payment_method_types"),
  }),
});
const listItem = z.looseObject({
  object: z.literal("checkout.session"),
  id: z.string().regex(cs),
  livemode: z.literal(false),
  client_reference_id: z.string().nullable(),
  metadata: z.record(z.string(), z.string()).nullable(),
});
const sessionPage = z.object({
  object: z.literal("list"),
  url: z.literal(sessionsPath),
  has_more: z.boolean(),
  data: z.array(listItem).max(100),
});
function createBody(t: Target, legacy: boolean) {
  const b = new URLSearchParams({
    mode: "payment",
    "adaptive_pricing[enabled]": "false",
    client_reference_id: t.id,
    success_url: t.returnUrl,
    cancel_url: t.returnUrl,
    customer_email: t.email,
    [legacy ? "payment_method_types[0]" : "allowed_payment_method_types[0]"]:
      "card",
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": t.currency,
    "line_items[0][price_data][unit_amount]": String(t.amount),
    "line_items[0][price_data][product_data][name]":
      "Signed agreement payment (test)",
  });
  for (const [k, v] of Object.entries(t.metadata)) {
    b.set("metadata[" + k + "]", v);
    b.set("payment_intent_data[metadata][" + k + "]", v);
  }
  return b;
}
async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw invalid();
  }
}
export function stripe(config: Config, send: typeof fetch = fetch) {
  if (!testKey(config.key)) throw invalid();
  async function request(path: string, body?: URLSearchParams, key?: string) {
    try {
      return await send("https://api.stripe.com" + path, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: "Bearer " + config.key,
          "Stripe-Version": API_VERSION,
          ...(body
            ? {
                "content-type": "application/x-www-form-urlencoded",
                "Idempotency-Key": key!,
              }
            : {}),
        },
        ...(body ? { body: body.toString() } : {}),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(7000),
      });
    } catch {
      throw invalid();
    }
  }
  async function api(path: string, body?: URLSearchParams, key?: string) {
    const res = await request(path, body, key);
    if (!res.ok) throw invalid();
    return readJson(res);
  }
  async function findLegacySession(t: Target): Promise<string | null> {
    const seen = new Set<string>();
    let match: string | null = null;
    const query = new URLSearchParams({ limit: "100" });
    for (let page = 0; page < 5; page++) {
      const parsed = sessionPage.safeParse(
        await api(sessionsPath + "?" + query),
      );
      if (!parsed.success) throw invalid();
      const { data, has_more } = parsed.data;
      if (page > 0 && data.length === 0) throw invalid();
      for (const item of data) {
        if (seen.has(item.id)) throw invalid();
        seen.add(item.id);
        if (
          item.client_reference_id === t.id ||
          item.metadata?.payment_id === t.id ||
          item.metadata?.purpose_sha256 === t.metadata.purpose_sha256
        ) {
          if (match) throw invalid();
          match = check(item, t).id;
        }
      }
      if (!has_more) return match;
      const cursor = data.at(-1)?.id;
      if (!cursor) throw invalid();
      query.set("starting_after", cursor);
    }
    throw hold(
      "The Stripe Checkout search was incomplete. The payment needs reconciliation.",
    );
  }
  function check(raw: unknown, t: Target, id?: string): Session {
    const p = session.safeParse(raw);
    if (!p.success) throw invalid();
    const s = p.data;
    if (
      (id && s.id !== id) ||
      s.client_reference_id !== t.id ||
      s.amount_total !== t.amount ||
      s.amount_subtotal !== t.amount ||
      s.currency !== t.currency ||
      s.customer_email.toLowerCase() !== t.email.toLowerCase() ||
      s.success_url !== t.returnUrl ||
      s.cancel_url !== t.returnUrl ||
      canonicalJson(s.metadata) !== canonicalJson(t.metadata)
    )
      throw invalid();
    if (s.url) {
      const u = new URL(s.url);
      if (
        u.origin !== "https://checkout.stripe.com" ||
        u.username ||
        u.password ||
        (u.pathname !== "/c/pay/" + s.id && u.pathname !== "/g/pay/" + s.id)
      )
        throw invalid();
    }
    return s;
  }
  return {
    binding: {
      workspace: config.workspace,
      account: config.account,
      app: config.app,
    },
    async account() {
      const r = z
        .object({ object: z.literal("account"), id: z.literal(config.account) })
        .safeParse(await api("/v1/account"));
      if (!r.success) throw invalid();
    },
    async create(t: Target, key: string) {
      if (key !== checkoutKey(t.id) && key !== checkoutKey(t.id, true))
        throw invalid();
      return check(await api(sessionsPath, createBody(t, false), key), t).id;
    },
    async recoverLegacy(t: Target): Promise<string | null> {
      const res = await request(
        sessionsPath,
        createBody(t, true),
        checkoutKey(t.id),
      );
      if (res.ok) return check(await readJson(res), t).id;
      if (
        res.status !== 400 ||
        !legacyRejection.safeParse(await readJson(res)).success
      )
        throw hold(
          "The original Stripe Checkout attempt needs reconciliation.",
        );
      return findLegacySession(t);
    },
    async session(id: string, t: Target) {
      if (!cs.test(id)) throw invalid();
      return check(await api("/v1/checkout/sessions/" + id), t, id);
    },
    async receipt(s: Session, t: Target) {
      if (
        s.status !== "complete" ||
        s.payment_status !== "paid" ||
        s.customer_details?.email?.toLowerCase() !== t.email.toLowerCase() ||
        !s.payment_intent
      )
        throw invalid();
      const result = intent.safeParse(
        await api(
          "/v1/payment_intents/" +
            s.payment_intent +
            "?expand%5B%5D=latest_charge",
        ),
      );
      if (!result.success) throw invalid();
      const p = result.data,
        ch = p.latest_charge;
      if (
        p.id !== s.payment_intent ||
        p.amount !== t.amount ||
        p.amount_received !== t.amount ||
        p.currency !== t.currency ||
        canonicalJson(p.metadata) !== canonicalJson(t.metadata) ||
        ch.payment_intent !== p.id ||
        ch.amount !== t.amount ||
        ch.amount_captured !== t.amount ||
        ch.currency !== t.currency
      )
        throw invalid();
      return {
        schema: "signudoc-stripe-test-receipt-v1",
        account: config.account,
        session: s.id,
        intent: p.id,
        charge: ch.id,
        mode: "test",
        amount: t.amount,
        currency: t.currency,
        purpose: t.metadata,
      };
    },
  };
}
export type Stripe = ReturnType<typeof stripe>;
