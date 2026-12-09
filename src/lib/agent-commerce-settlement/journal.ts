import { createHash } from "node:crypto";
import type { DbExecutor } from "../db/connection.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import type { Receipt } from "../agent-pilot-dual/native.ts";

export type SettlementBinding = {
  workspaceId: string;
  jobId: string;
  commitmentId: string;
  ownerAddress: string;
  buyerPublicKey: string;
  offerHash: string;
  deliveryAcceptanceHash: string;
  amountMinor: number;
  currency: "AUD";
  receipt: Receipt;
  /** The immutable buyer-signed offer acceptance event, supplied by spend. */
  commitmentIdempotencyKey: string;
};
export type SettlementRow = Omit<
  SettlementBinding,
  "commitmentIdempotencyKey"
> & {
  idempotencyKey: string;
  paymentIntentId: string | null;
  chargeId: string | null;
  verifiedAt: Date | null;
  createdAt: Date;
  checks: number;
};
type SettlementDbRow = {
  workspace_id: string;
  job_id: string;
  commitment_id: string;
  owner_address: string;
  buyer_public_key: string;
  offer_hash: string;
  delivery_acceptance_hash: string;
  amount_minor: number;
  currency: SettlementBinding["currency"];
  native_receipt: Receipt;
  idempotency_key: string;
  payment_intent_id: string | null;
  charge_id: string | null;
  verified_at: Date | null;
  created_at: Date;
  checks: number;
};
const conflict = () => {
  throw new TenantError(
    "mismatch",
    "This negotiated brief already has a different settlement binding.",
    409,
  );
};
const idempotency = (b: SettlementBinding) =>
  "signudoc-negotiated-brief-v1-" +
  createHash("sha256")
    .update(
      canonicalJson({
        workspaceId: b.workspaceId,
        jobId: b.jobId,
        commitmentId: b.commitmentId,
        ownerAddress: b.ownerAddress.toLowerCase(),
        buyerPublicKey: b.buyerPublicKey,
        offerHash: b.offerHash,
        deliveryAcceptanceHash: b.deliveryAcceptanceHash,
        amountMinor: b.amountMinor,
        currency: b.currency,
        receipt: b.receipt,
        commitmentIdempotencyKey: b.commitmentIdempotencyKey,
      }),
    )
    .digest("hex");
const same = (row: SettlementDbRow, b: SettlementBinding, key: string) =>
  row.workspace_id === b.workspaceId &&
  row.job_id === b.jobId &&
  row.commitment_id === b.commitmentId &&
  row.owner_address === b.ownerAddress.toLowerCase() &&
  row.buyer_public_key === b.buyerPublicKey &&
  row.offer_hash === b.offerHash &&
  row.delivery_acceptance_hash === b.deliveryAcceptanceHash &&
  Number(row.amount_minor) === b.amountMinor &&
  row.currency === b.currency &&
  row.idempotency_key === key &&
  canonicalJson(row.native_receipt) === canonicalJson(b.receipt);
const map = (r: SettlementDbRow): SettlementRow => ({
  workspaceId: r.workspace_id,
  jobId: r.job_id,
  commitmentId: r.commitment_id,
  ownerAddress: r.owner_address,
  buyerPublicKey: r.buyer_public_key,
  offerHash: r.offer_hash,
  deliveryAcceptanceHash: r.delivery_acceptance_hash,
  amountMinor: Number(r.amount_minor),
  currency: r.currency,
  receipt: r.native_receipt,
  idempotencyKey: r.idempotency_key,
  paymentIntentId: r.payment_intent_id,
  chargeId: r.charge_id,
  verifiedAt: r.verified_at,
  createdAt: r.created_at,
  checks: Number(r.checks),
});

export async function reserveSettlement(
  db: DbExecutor,
  binding: SettlementBinding,
): Promise<SettlementRow> {
  const key = idempotency(binding);
  await db.query(
    `insert into signudoc_agent_commerce_settlements
    (workspace_id,job_id,commitment_id,owner_address,buyer_public_key,offer_hash,delivery_acceptance_hash,amount_minor,currency,native_receipt,idempotency_key)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11) on conflict(workspace_id,job_id) do nothing`,
    [
      binding.workspaceId,
      binding.jobId,
      binding.commitmentId,
      binding.ownerAddress.toLowerCase(),
      binding.buyerPublicKey,
      binding.offerHash,
      binding.deliveryAcceptanceHash,
      binding.amountMinor,
      binding.currency,
      canonicalJson(binding.receipt),
      key,
    ],
  );
  const result = await db.query<SettlementDbRow>(
    "select * from signudoc_agent_commerce_settlements where workspace_id=$1 and job_id=$2",
    [binding.workspaceId, binding.jobId],
  );
  const row = result.rows[0];
  if (!row || !same(row, binding, key)) conflict();
  return map(row);
}
export async function attachIntent(
  db: DbExecutor,
  row: SettlementRow,
  id: string,
) {
  const result = await db.query(
    `update signudoc_agent_commerce_settlements set provider='stripe-test',payment_intent_id=$3,updated_at=now()
    where workspace_id=$1 and job_id=$2 and (payment_intent_id is null or payment_intent_id=$3)`,
    [row.workspaceId, row.jobId, id],
  );
  if (result.rowCount !== 1) conflict();
}
export async function markVerified(
  db: DbExecutor,
  row: SettlementRow,
  intent: string | null,
  charge: string | null,
) {
  const result = await db.query(
    `update signudoc_agent_commerce_settlements set provider=$3,payment_intent_id=$4,charge_id=$5,verified_at=now(),checks=checks+1,updated_at=now()
    where workspace_id=$1 and job_id=$2 and (payment_intent_id is null or payment_intent_id=$4) and (charge_id is null or charge_id=$5)`,
    [row.workspaceId, row.jobId, intent ? "stripe-test" : null, intent, charge],
  );
  if (result.rowCount !== 1) conflict();
}
