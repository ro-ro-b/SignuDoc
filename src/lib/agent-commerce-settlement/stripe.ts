import type { DbExecutor } from "../db/connection.ts";
import type { SettlementMerchant } from "./config.ts";
import { attachIntent, markVerified, type SettlementRow } from "./journal.ts";
import { TenantError } from "../dual-tenant/protocol.ts";

const api = "https://api.stripe.com/v1";
const visa = "pm_card_visa";
type StripeReadback = {
  object?: unknown;
  id?: unknown;
  livemode?: unknown;
  status?: unknown;
  amount?: unknown;
  amount_received?: unknown;
  amount_captured?: unknown;
  amount_refunded?: unknown;
  currency?: unknown;
  metadata?: Record<string, unknown>;
  latest_charge?: string | { id?: unknown } | null;
  payment_intent?: unknown;
  paid?: unknown;
  captured?: unknown;
  refunded?: unknown;
  disputed?: unknown;
  has_more?: unknown;
  data?: ({ id?: unknown } | null)[];
};

function fail(message: string): never {
  throw new TenantError("not_ready", message, 502);
}
const isId = (value: unknown, prefix: string): value is string =>
  typeof value === "string" &&
  new RegExp(`^${prefix}_[A-Za-z0-9]+$`).test(value);
async function request(key: string, path: string, init?: RequestInit) {
  let response: Response;
  try {
    response = await fetch(api + path, {
      ...init,
      headers: {
        authorization: "Bearer " + key,
        "Stripe-Version": "2026-10-28.endive",
        ...(init?.headers ?? {}),
      },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(7000),
    });
  } catch {
    return fail(
      "Stripe could not be reached; the journal is retained for reconciliation.",
    );
  }
  let json: StripeReadback;
  try {
    json = await response.json();
  } catch {
    return fail("Stripe returned an unreadable response.");
  }
  if (!response.ok)
    fail(
      `Stripe returned HTTP ${response.status}; reconcile the same settlement before retrying.`,
    );
  return json;
}
const metadata = (row: SettlementRow) => ({
  settlement: "negotiated-brief",
  job_id: row.jobId,
  commitment_id: row.commitmentId,
  offer_hash: row.offerHash,
  delivery_acceptance_hash: row.deliveryAcceptanceHash,
  native_action_id: row.receipt.actionId,
});
function validate(
  intent: StripeReadback,
  charge: StripeReadback,
  row: SettlementRow,
) {
  const meta = metadata(row);
  const equal = (source: StripeReadback) =>
    Object.entries(meta).every(
      ([key, value]) => source?.metadata?.[key] === value,
    );
  if (!(
    intent?.object === "payment_intent" &&
    intent.livemode === false &&
    intent.status === "succeeded" &&
    intent.amount === row.amountMinor &&
    intent.amount_received === row.amountMinor &&
    intent.currency === "aud" &&
    equal(intent) &&
    charge?.object === "charge" &&
    charge.livemode === false &&
    charge.status === "succeeded" &&
    charge.payment_intent === intent.id &&
    charge.amount === row.amountMinor &&
    charge.amount_captured === row.amountMinor &&
    charge.amount_refunded === 0 &&
    charge.currency === "aud" &&
    charge.paid === true &&
    charge.captured === true &&
    charge.refunded === false &&
    charge.disputed === false &&
    equal(charge)
  ))
    fail("Stripe did not prove the exact test settlement.");
}
/** Journal is reserved before the sole POST.  Retries use the same provider idempotency key within its retention window.
 * Once the intent ID is recorded, rechecks only read Stripe. */
export async function settleStripeTest(
  db: DbExecutor,
  merchant: SettlementMerchant,
  row: SettlementRow,
) {
  if (row.amountMinor === 0) {
    await markVerified(db, row, null, null);
    return { state: "zero-value-verified" as const };
  }
  const account = await request(merchant.key, "/account");
  if (
    account?.object !== "account" ||
    account.id !== merchant.accountId ||
    account.livemode === true
  )
    fail("Configured Stripe account is not the bound test account.");
  let intentId = row.paymentIntentId;
  if (!intentId) {
    if (Date.now() - new Date(row.createdAt).getTime() > 20 * 60 * 60 * 1000)
      fail(
        "The provider retry window has closed. Reconcile the original test order.",
      );
    const form = new URLSearchParams({
      amount: String(row.amountMinor),
      currency: "aud",
      payment_method: visa,
      confirm: "true",
      "allowed_payment_method_types[0]": "card",
    });
    for (const [key, value] of Object.entries(metadata(row)))
      form.set(`metadata[${key}]`, value);
    const created = await request(merchant.key, "/payment_intents", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "Idempotency-Key": row.idempotencyKey,
      },
      body: form.toString(),
    });
    if (!isId(created?.id, "pi") || created.livemode !== false)
      fail("Stripe did not return a test PaymentIntent.");
    intentId = created.id;
    await attachIntent(db, row, intentId);
  }
  if (!intentId) fail("The journal has no reconciled PaymentIntent.");
  const resolvedIntentId = intentId;
  const intent = await request(
    merchant.key,
    `/payment_intents/${encodeURIComponent(resolvedIntentId)}?expand[]=latest_charge`,
  );
  const chargeId =
    typeof intent?.latest_charge === "string"
      ? intent.latest_charge
      : intent?.latest_charge?.id;
  if (row.chargeId && row.chargeId !== chargeId)
    fail("The recorded Stripe charge changed.");
  if (!isId(chargeId, "ch"))
    fail("Stripe PaymentIntent has no independently readable charge.");
  const exactChargeId = chargeId;
  const charge = await request(
    merchant.key,
    `/charges/${encodeURIComponent(exactChargeId)}`,
  );
  const count = await request(
    merchant.key,
    `/charges?payment_intent=${encodeURIComponent(resolvedIntentId)}&limit=100`,
  );
  if (
    count?.object !== "list" ||
    count.has_more !== false ||
    !Array.isArray(count.data) ||
    count.data.length !== 1 ||
    count.data[0]?.id !== exactChargeId
  )
    fail("Stripe charge-count readback is not exactly one charge.");
  if (intent.id !== resolvedIntentId || charge.id !== exactChargeId)
    fail("The returned provider objects differ from the recorded IDs.");
  validate(intent, charge, row);
  await markVerified(db, row, resolvedIntentId, exactChargeId);
  return {
    state: row.paymentIntentId
      ? ("replayed-and-verified" as const)
      : ("paid-and-verified" as const),
    intent: resolvedIntentId,
    charge: exactChargeId,
  };
}
