import { z } from "zod";
import { queryOne, type DbExecutor } from "../db/connection.ts";
import type { AgreementFacts } from "../dual-human/agreement.ts";
import { intakeDraftDigest } from "../dual-tenant/intake-origin.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
export const currency = z.enum(["usd", "aud", "gbp", "eur"]);
export const termsSchema = z
  .object({
    schema: z.literal("signudoc-test-payment-v1"),
    payment_id: z.uuid(),
    payer_id: z.string(),
    position: z.number().int().positive(),
    amount_minor: z.number().int().min(100).max(99999999),
    currency,
    account_id: z.string(),
    salt: z.string(),
    draft_sha256: z.string(),
  })
  .strict();
export type PaymentTerms = z.infer<typeof termsSchema>;
export type Payment = {
  id: string;
  workspace_id: string;
  envelope_id: string;
  payer_id: string;
  position: number;
  amount: number;
  currency: PaymentTerms["currency"];
  account_id: string;
  terms_salt: string;
  draft_digest: string;
  created_at: number;
  checkout_attempted_at: number | null;
  checkout_wire_version: 2 | null;
  checkout_idempotency_key: string | null;
  return_url: string | null;
  session_id: string | null;
};
export const hold = (s: string) => new TenantError("not_ready", s, 409);
export const toTerms = (p: Payment): PaymentTerms => ({
  schema: "signudoc-test-payment-v1",
  payment_id: p.id,
  payer_id: p.payer_id,
  position: p.position,
  amount_minor: p.amount,
  currency: p.currency,
  account_id: p.account_id,
  salt: p.terms_salt,
  draft_sha256: p.draft_digest,
});
export async function readPayment(db: DbExecutor, id: string) {
  return queryOne<Payment>(
    db,
    "select * from dual_agreement_payments where id=$1",
    [id],
  );
}
export async function paymentForEnvelope(db: DbExecutor, id: string) {
  const ready = await queryOne<{ ok: boolean }>(
    db,
    "select to_regclass('public.dual_agreement_payments') is not null as ok",
  );
  if (!ready?.ok) return null;
  return queryOne<Payment>(
    db,
    "select * from dual_agreement_payments where envelope_id=$1",
    [id],
  );
}
export async function frozenTermsExist(db: DbExecutor, envelopeId: string) {
  const tables = await queryOne<{ ok: boolean }>(
    db,
    "select to_regclass('public.dual_tenant_agreements') is not null as ok",
  );
  if (!tables?.ok) return false;
  const row = await queryOne<{ ok: boolean }>(
    db,
    "select convert_from(manifest,'UTF8')::jsonb ? 'payment' as ok from dual_tenant_agreements where envelope_id=$1",
    [envelopeId],
  );
  return row?.ok === true;
}
export async function readPaymentTerms(db: DbExecutor, facts: AgreementFacts) {
  const p = await paymentForEnvelope(db, facts.envelope.id);
  if (!p) return undefined;
  if (
    p.draft_digest !== (await intakeDraftDigest(db, facts)) ||
    facts.signers[p.position - 1]?.id !== p.payer_id
  )
    throw hold(
      "The document or parties differ from the approved payment terms. Review them before recording.",
    );
  return toTerms(p);
}
