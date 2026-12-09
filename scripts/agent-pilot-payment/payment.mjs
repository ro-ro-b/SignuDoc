import { createHash } from "node:crypto";
import { pilotBinding } from "./merchant.mjs";

export const AMOUNT = 1800;
export const CURRENCY = "aud";
export const CATALOGUE_JOB_ID = "catalogue-100";
export const TEST_METHOD = "pm_card_visa";
const api = "https://api.stripe.com/v1";
export { pilotTestKey } from "./merchant.mjs";
export const canonical = (value) =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : value && typeof value === "object"
      ? `{${Object.keys(value)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
          .join(",")}}`
      : JSON.stringify(value);
export const sha256 = (value) =>
  createHash("sha256")
    .update(typeof value === "string" ? value : canonical(value))
    .digest("hex");
export class PilotPaymentError extends Error {}
const fail = (message) => {
  throw new PilotPaymentError(message);
};

export function configuration(
  env = process.env,
  { workspaceId, stripeAccountId, runId } = {},
) {
  const pilot = pilotBinding(env, runId);
  if (pilot.supplied) {
    if (!pilot.merchant)
      fail(
        "agent-pilot Stripe configuration must be a complete test-only workspace, account, and exact run binding.",
      );
    const { workspace, account, key, runId: boundRun } = pilot.merchant;
    if (
      (workspaceId && workspace !== workspaceId) ||
      (stripeAccountId && account !== stripeAccountId)
    )
      fail(
        "agent-pilot Stripe configuration is not bound to this workspace and account.",
      );
    return { workspace, account, key, runId: boundRun, pilot: true };
  }
  const workspace = env.SIGNUDOC_STRIPE_TEST_WORKSPACE_ID,
    account = env.SIGNUDOC_STRIPE_TEST_ACCOUNT_ID,
    key = env.SIGNUDOC_STRIPE_TEST_KEY;
  if (
    !workspace ||
    !/^acct_[A-Za-z0-9]+$/.test(account ?? "") ||
    !/^(?:sk|rk)_test_[A-Za-z0-9]{12,}$/.test(key ?? "")
  )
    fail(
      "existing Stripe configuration is not a restricted/secret test-key workspace binding.",
    );
  if (
    (workspaceId && workspace !== workspaceId) ||
    (stripeAccountId && account !== stripeAccountId)
  )
    fail(
      "existing Stripe configuration is not bound to this workspace and account.",
    );
  return { workspace, account, key, runId: null, pilot: false };
}

/** `verifyFinalAcceptance` must verify final buyer acceptance on the pinned chain. */
export async function finalAcceptance(raw, verifyFinalAcceptance) {
  if (
    !raw ||
    raw.schema !== "signudoc-agent-catalogue-payment-acceptance-v1" ||
    typeof raw.runId !== "string" ||
    raw.catalogueJobId !== CATALOGUE_JOB_ID ||
    raw.amount !== AMOUNT ||
    raw.currency !== CURRENCY ||
    !/^[a-f0-9]{64}$/.test(raw.finalAcceptanceEventHash ?? "") ||
    !/^[a-f0-9]{64}$/.test(raw.termsHash ?? "") ||
    !/^[a-f0-9]{64}$/.test(raw.deliveryHash ?? "")
  )
    fail("final acceptance transcript is not exact and complete.");
  if (
    typeof verifyFinalAcceptance !== "function" ||
    (await verifyFinalAcceptance(
      raw.finalAcceptanceEventHash,
      raw.runId,
      raw.catalogueJobId,
    )) !== true
  )
    fail(
      "final buyer acceptance has not been independently verified on the pinned chain.",
    );
  return {
    runId: raw.runId,
    catalogueJobId: raw.catalogueJobId,
    finalAcceptanceEventHash: raw.finalAcceptanceEventHash,
    termsHash: raw.termsHash,
    deliveryHash: raw.deliveryHash,
  };
}

function target(accepted) {
  const immutable = {
    run_id: accepted.runId,
    catalogue_job_id: accepted.catalogueJobId,
    final_acceptance_event_hash: accepted.finalAcceptanceEventHash,
    terms_hash: accepted.termsHash,
    delivery_hash: accepted.deliveryHash,
    amount: AMOUNT,
    currency: CURRENCY,
  };
  return {
    immutable,
    idempotency: `signudoc-agent-pilot-v1-${sha256(immutable)}`,
    recoveryIdempotency: `signudoc-agent-pilot-v2-${sha256(immutable)}`,
    metadata: Object.fromEntries(
      Object.entries(immutable).map(([key, value]) => [key, String(value)]),
    ),
  };
}
async function stripeResult(
  key,
  path,
  { method = "GET", body, idempotency } = {},
  send = fetch,
) {
  const headers = {
    Authorization: `Bearer ${key}`,
    "Stripe-Version": "2026-10-28.endive",
  };
  if (body)
    Object.assign(headers, {
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": idempotency,
    });
  let response;
  try {
    response = await send(api + path, {
      method,
      headers,
      body,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(7000),
    });
  } catch {
    fail("Stripe could not be reached; reconciliation is required.");
  }
  let json;
  try {
    json = await response.json();
  } catch {
    fail("Stripe returned an unreadable response.");
  }
  return { response, json };
}
function stripeFailure(response, json) {
  if (!response.ok) {
    const reference = response.headers.get("request-id");
    const suffix = /^req_[a-z0-9]{1,80}$/i.test(reference ?? "")
      ? ` Reference ${reference}.`
      : "";
    fail(`Stripe returned HTTP ${response.status} for the test payment.${suffix}`);
  }
}
async function stripe(key, path, options = {}, send = fetch) {
  const result = await stripeResult(key, path, options, send);
  stripeFailure(result.response, result.json);
  return result.json;
}
function paymentBody(t, legacy = false) {
  return new URLSearchParams({
    amount: String(AMOUNT),
    currency: CURRENCY,
    payment_method: TEST_METHOD,
    [legacy ? "payment_method_types[]" : "allowed_payment_method_types[0]"]:
      "card",
    confirm: "true",
    ...Object.fromEntries(
      Object.entries(t.metadata).map(([key, value]) => [
        `metadata[${key}]`,
        value,
      ]),
    ),
  }).toString();
}
function isIdempotencyConflict({ response, json }) {
  return (
    response.status === 400 && json?.error?.type === "idempotency_error"
  );
}
function isPublishedLegacyFieldRejection({ response, json }) {
  const message = json?.error?.message;
  return (
    response.status === 400 &&
    json?.error?.type === "invalid_request_error" &&
    typeof message === "string" &&
    /^The `payment_method_types` parameter is no longer supported\.(?:\s|$)/.test(
      message,
    )
  );
}
function providerIntentId(intent) {
  if (
    intent?.object !== "payment_intent" ||
    intent?.livemode !== false ||
    !/^pi_[A-Za-z0-9]+$/.test(intent.id ?? "")
  )
    fail("Stripe did not return a test PaymentIntent.");
  return intent.id;
}
function metadataMatches(intent, metadata) {
  return Object.entries(metadata).every(
    ([key, value]) => intent?.metadata?.[key] === value,
  );
}
async function findExistingIntent(key, t, send) {
  const [intents, charges] = await Promise.all([
    stripe(key, "/payment_intents?limit=100", {}, send),
    stripe(key, "/charges?limit=100", {}, send),
  ]);
  if (
    intents?.object !== "list" ||
    intents.has_more !== false ||
    !Array.isArray(intents.data) ||
    charges?.object !== "list" ||
    charges.has_more !== false ||
    !Array.isArray(charges.data)
  )
    fail("full Stripe account reconciliation is incomplete.");
  if (intents.data.length === 0 && charges.data.length === 0) return null;
  // This is a dedicated merchant account: anything already present must be
  // the single, complete exact record. A stray object or partial metadata is
  // never a reason to create another payment under v2.
  if (intents.data.length !== 1 || charges.data.length !== 1)
    fail("full Stripe account reconciliation found unrelated or ambiguous records.");
  if (!metadataMatches(intents.data[0], t.metadata))
    fail("full Stripe account reconciliation found a partial PaymentIntent match.");
  const id = providerIntentId(intents.data[0]);
  const related = charges.data;
  const latest =
    typeof intents.data[0].latest_charge === "string"
      ? intents.data[0].latest_charge
      : intents.data[0].latest_charge?.id;
  if (latest !== related[0]?.id || !metadataMatches(related[0], t.metadata))
    fail("full Stripe account reconciliation found a conflicting charge binding.");
  return id;
}
function verifyProvider(intent, charge, target) {
  const metadata = target.metadata;
  const valid =
    intent?.object === "payment_intent" &&
    intent.livemode === false &&
    intent.status === "succeeded" &&
    typeof intent.payment_method === "string" &&
    (intent.payment_method === TEST_METHOD ||
      (/^pm_[A-Za-z0-9]+$/.test(intent.payment_method) &&
        charge?.payment_method_details?.card?.brand === "visa" &&
        charge?.payment_method_details?.card?.last4 === "4242")) &&
    intent.amount === AMOUNT &&
    intent.amount_received === AMOUNT &&
    intent.currency === CURRENCY &&
    metadataMatches(intent, metadata) &&
    charge?.object === "charge" &&
    charge.livemode === false &&
    charge.status === "succeeded" &&
    charge.payment_method === intent.payment_method &&
    charge.paid === true &&
    charge.captured === true &&
    charge.refunded === false &&
    charge.disputed === false &&
    charge.amount === AMOUNT &&
    charge.amount_captured === AMOUNT &&
    charge.amount_refunded === 0 &&
    charge.currency === CURRENCY &&
    charge.payment_intent === intent.id &&
    (!(charge.metadata && Object.keys(charge.metadata).length) ||
      metadataMatches(charge, metadata));
  if (!valid)
    fail("Stripe evidence does not prove the exact A$18 test payment.");
}
export async function availability({
  env = process.env,
  workspaceId,
  stripeAccountId,
  send = fetch,
} = {}) {
  const { key, account: expected } = configuration(env, {
    workspaceId,
    stripeAccountId,
  });
  const account = await stripe(key, "/account", {}, send);
  if (account?.object !== "account" || account.id !== expected)
    fail("configured Stripe account is not the bound account.");
  return { available: true, provider: "stripe-test", livemode: false };
}
/** Journal: reserve() atomically INSERTs before POST with UNIQUE(run_id,catalogue_job_id), rejects a different immutable binding, and returns canonical row. */
export async function pay({
  transcript,
  journal,
  verifyFinalAcceptance,
  workspaceId,
  stripeAccountId,
  env = process.env,
  send = fetch,
}) {
  if (typeof workspaceId !== "string" || typeof stripeAccountId !== "string")
    fail("explicit workspace and Stripe account binding are required.");
  const accepted = await finalAcceptance(transcript, verifyFinalAcceptance);
  const { key, pilot } = configuration(env, {
    workspaceId,
    stripeAccountId,
    runId: accepted.runId,
  });
  const t = target(accepted);
  if (
    !journal ||
    !["reserve", "attachIntent", "verified"].every(
      (method) => typeof journal[method] === "function",
    )
  )
    fail("a database-backed atomic payment journal is required.");
  const row = await journal.reserve({
    ...t.immutable,
    idempotency_key: t.idempotency,
  });
  if (
    !row ||
    Object.entries(t.immutable).some(([key, value]) => row[key] !== value) ||
    row.idempotency_key !== t.idempotency
  )
    fail("journal did not preserve the immutable final-acceptance binding.");
  let intentId = row.payment_intent_id;
  let newlyCreated = false;
  const replay = Boolean(intentId);
  if (!intentId) {
    const createdAt = Date.parse(row.reserved_at ?? "");
    if (
      !Number.isFinite(createdAt) ||
      Date.now() - createdAt < 0 ||
      Date.now() - createdAt >= 23 * 60 * 60 * 1000
    )
      fail(
        "unresolved payment reservation requires reconciliation; no new Stripe request was made.",
      );
    // Account identity is checked immediately before the first mutating request.
    const account = await stripe(key, "/account", {}, send);
    if (
      account?.object !== "account" ||
      account.id !== stripeAccountId ||
      account.livemode === true
    )
      fail("configured Stripe account is not the bound test account.");
    const corrected = await stripeResult(
      key,
      "/payment_intents",
      {
        method: "POST",
        body: paymentBody(t),
        idempotency: t.idempotency,
      },
      send,
    );
    if (corrected.response.ok) {
      intentId = providerIntentId(corrected.json);
      newlyCreated = true;
    } else if (pilot && isIdempotencyConflict(corrected)) {
      // This exact body/key replay is the only legacy recovery request. A
      // response can either identify the old intent or prove the legacy field
      // is no longer accepted; every other outcome remains fail-closed.
      const legacy = await stripeResult(
        key,
        "/payment_intents",
        {
          method: "POST",
          body: paymentBody(t, true),
          idempotency: t.idempotency,
        },
        send,
      );
      if (legacy.response.ok) {
        intentId = providerIntentId(legacy.json);
      } else if (isPublishedLegacyFieldRejection(legacy)) {
        // Do not create under a new key until both complete account lists show
        // that there is no exact, already-created intent to adopt.
        intentId = await findExistingIntent(key, t, send);
        if (!intentId) {
          const recovered = await stripeResult(
            key,
            "/payment_intents",
            {
              method: "POST",
              body: paymentBody(t),
              idempotency: t.recoveryIdempotency,
            },
            send,
          );
          stripeFailure(recovered.response, recovered.json);
          intentId = providerIntentId(recovered.json);
          newlyCreated = true;
        }
      } else {
        fail(
          "legacy Stripe recovery is incomplete or ambiguous; reconciliation is required.",
        );
      }
    } else {
      stripeFailure(corrected.response, corrected.json);
    }
    if (newlyCreated) {
      // Persist a provider-created ID before slow readbacks so a timeout can
      // be reconciled, rather than starting another payment attempt.
      await journal.attachIntent({
        run_id: accepted.runId,
        catalogue_job_id: accepted.catalogueJobId,
        payment_intent_id: intentId,
      });
    }
  }
  const intent = await stripe(
      key,
      `/payment_intents/${encodeURIComponent(intentId)}?expand[]=latest_charge`,
      {},
      send,
    ),
    chargeId =
      typeof intent.latest_charge === "string"
        ? intent.latest_charge
        : intent.latest_charge?.id;
  if (intent.id !== intentId)
    fail("Stripe returned a PaymentIntent other than the reconciled ID.");
  if (typeof chargeId !== "string")
    fail("Stripe PaymentIntent has no charge for independent verification.");
  const charge = await stripe(
    key,
    `/charges/${encodeURIComponent(chargeId)}`,
    {},
    send,
  );
  if (charge.id !== chargeId)
    fail("Stripe returned a charge other than the PaymentIntent latest charge.");
  verifyProvider(intent, charge, t);
  const charges = await stripe(
    key,
    `/charges?payment_intent=${encodeURIComponent(intent.id)}&limit=100`,
    {},
    send,
  );
  if (
    charges?.object !== "list" ||
    charges.has_more !== false ||
    !Array.isArray(charges.data) ||
    charges.data.length !== 1 ||
    charges.data[0]?.id !== charge.id
  )
    fail("Stripe charge-count readback is not exactly one matching charge.");
  if (row.payment_intent_id && row.payment_intent_id !== intent.id) {
    fail("journal and Stripe PaymentIntent reconciliation conflict.");
  }
  if (!row.payment_intent_id && !newlyCreated) {
    await journal.attachIntent({
      run_id: accepted.runId,
      catalogue_job_id: accepted.catalogueJobId,
      payment_intent_id: intent.id,
    });
  }
  await journal.verified({
    run_id: accepted.runId,
    catalogue_job_id: accepted.catalogueJobId,
    payment_intent_id: intent.id,
    charge_id: charge.id,
  });
  return {
    state: replay ? "replayed-and-verified" : "paid-and-verified",
    provider: "stripe-test",
    amount: AMOUNT,
    currency: CURRENCY,
    payment_intent_id: intent.id,
    charge_id: charge.id,
    finalAcceptanceEventHash: accepted.finalAcceptanceEventHash,
  };
}
