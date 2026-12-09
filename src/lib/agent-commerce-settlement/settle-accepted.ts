import { createHash } from "node:crypto";
import { proveSender } from "../dual-tenant/authority.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { readBrief } from "../agent-briefs/store.ts";
import { queryOne } from "../db/connection.ts";
import { recordPrivateAccepted } from "../agent-pilot-dual/issue.ts";
import { reserveSettlement } from "./journal.ts";
import { settlementMerchant } from "./config.ts";
import { settleStripeTest } from "./stripe.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const uuid = (value: unknown) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    value,
  );
type Commitment = {
  id: string;
  authority_id: string;
  job_id: string;
  offer_hash: string;
  buyer_public_key: string;
  amount_minor: number;
  currency: string;
  state: string;
  idempotency_key: string;
  workspace_id: string;
  status: string;
  previously_verified: boolean;
};

/** One owner-only settlement endpoint. Browser values select no money terms:
 * every value is matched to the signed brief and persisted commitment. */

export async function settleAcceptedBrief(input: {
  context: TenantContext;
  presence: SenderPresence;
  body: Record<string, unknown>;
}) {
  const { context, presence, body } = input;
  const allowed = ["authorityId", "jobId", "confirm"];
  if (
    Object.keys(body).some((key) => !allowed.includes(key)) ||
    body.confirm !== true ||
    !uuid(body.authorityId) ||
    !uuid(body.jobId)
  )
    throw new TenantError(
      "invalid_request",
      "Confirm one exact owner authority and negotiated brief.",
      400,
    );
  const authorityId = body.authorityId as string;
  const jobId = body.jobId as string;
  const owner = await proveSender(context, presence);
  const brief = await readBrief(jobId);
  const acceptance = brief.events.at(-1);
  if (
    !brief.acceptedOfferHash ||
    !brief.offer ||
    !brief.selectedSellerPublicKey ||
    !brief.delivery ||
    !brief.acceptedDeliveryHash ||
    brief.acceptedDeliveryHash !== brief.delivery.eventHash ||
    acceptance?.type !== "accept_delivery" ||
    acceptance.publicKey !== brief.buyerPublicKey ||
    acceptance.body.deliveryHash !== brief.delivery.eventHash
  )
    throw new TenantError(
      "not_ready",
      "Settlement requires the selected seller's current delivered revision and a later buyer acceptance of it.",
      409,
    );
  const offerHash = brief.acceptedOfferHash;
  const deliveryAcceptanceHash = brief.latestHash;
  const commitment = await queryOne<Commitment>(
    context.database,
    `select c.id::text,c.authority_id::text,c.job_id::text,c.offer_hash,c.buyer_public_key,c.amount_minor,c.currency,c.state,c.idempotency_key,m.workspace_id,m.status, exists (select 1 from signudoc_agent_commerce_settlements s where s.commitment_id=c.id and s.verified_at is not null and s.payment_intent_id is not null and s.charge_id is not null) as previously_verified
  from signudoc_agent_spend_commitments c join signudoc_agent_spend_mandates m on m.id=c.authority_id
  where c.authority_id=$1 and c.job_id=$2 and c.offer_hash=$3 for update`,
    [authorityId, jobId, offerHash],
  );
  if (
    !commitment ||
    commitment.workspace_id !== presence.workspace.id ||
    brief.brief.spendingAuthorityId !== authorityId ||
    (commitment.status !== "active" && !commitment.previously_verified) ||
    commitment.state !== "committed" ||
    commitment.buyer_public_key !== brief.buyerPublicKey ||
    commitment.amount_minor !== brief.offer.amountMinor ||
    commitment.currency !== brief.offer.currency
  )
    throw new TenantError(
      "mismatch",
      "No current owner mandate and commitment exactly match this accepted signed offer.",
      409,
    );
  const merchant = settlementMerchant();
  if (
    !merchant ||
    merchant.workspaceId !== presence.workspace.id ||
    merchant.jobId !== jobId ||
    commitment.amount_minor > 3000
  )
    throw new TenantError(
      "not_ready",
      "A fresh payment requires the exact job-scoped Stripe TEST workspace, job, account, and restricted key binding.",
      409,
    );
  const accepted = await recordPrivateAccepted(context, presence, {
    jobId: "negotiated-brief",
    runId: jobId,
    buyerKeySha256: digest(brief.buyerPublicKey),
    sellerKeySha256: digest(brief.selectedSellerPublicKey),
    termsSha256: offerHash,
    deliverySha256: createHash("sha256")
      .update(Buffer.from(brief.delivery.bytesBase64, "base64"))
      .digest("hex"),
    finalAcceptanceEventHash: deliveryAcceptanceHash,
  });
  const row = await reserveSettlement(context.database, {
    workspaceId: presence.workspace.id,
    jobId,
    commitmentId: commitment.id,
    ownerAddress: owner.address,
    buyerPublicKey: brief.buyerPublicKey,
    offerHash,
    deliveryAcceptanceHash,
    amountMinor: commitment.amount_minor,
    currency: "AUD",
    receipt: accepted.native,
    commitmentIdempotencyKey: commitment.idempotency_key,
  });
  if (row.amountMinor === 0)
    return {
      native: accepted.native,
      ...(accepted.privateProof ? { privateProof: accepted.privateProof } : {}),
      settlement: { state: "zero-value-verified" },
    };
  const settlement = await settleStripeTest(context.database, merchant, row);
  return {
    native: accepted.native,
    ...(accepted.privateProof ? { privateProof: accepted.privateProof } : {}),
    settlement: {
      ...settlement,
      provider: "stripe-test",
      amountMinor: row.amountMinor,
      currency: "AUD",
    },
  };
}
