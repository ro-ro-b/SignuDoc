import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { resolveAuthSecret } from "../utils/env.ts";
import { randomBytes, randomUUID } from "node:crypto";
import {
  queryOne,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import { proveSignedAgreement } from "../dual-contracts/proof.ts";
import { readAgreementFacts } from "../dual-human/agreement.ts";
import { proveSender, type SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { deriveInvitationToken } from "../dual-tenant/crypto.ts";
import {
  digest,
  proveEvent,
  publishEvent,
  readEvent,
  type PaymentScope,
} from "../dual-tenant/delegation-native.ts";
import {
  lockTenantEnvelope,
  readTenantEnvelope,
} from "../dual-tenant/draft.ts";
import { intakeDraftDigest } from "../dual-tenant/intake-origin.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { sha256Hex } from "../dual-tenant/snapshot.ts";
import { readOwnTenantAgreement } from "../dual-tenant/store.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import {
  readCookie,
  readVerifiedMethods,
  verificationCookieName,
} from "../signer-checks.ts";
import {
  currency,
  frozenTermsExist,
  hold,
  paymentForEnvelope,
  readPayment,
  termsSchema,
  toTerms,
  type Payment,
} from "./terms.ts";
import {
  checkoutKey,
  settings,
  stripe,
  type Stripe,
  type Target,
} from "./stripe.ts";
export const configured = () => {
  const config = settings();
  return config && resolveAuthSecret() ? stripe(config) : null;
};
function requireTestPaymentNetwork(c: TenantContext) {
  if (workspaceNetwork(c.transport.bases) === "mainnet") throw new TenantError("not_ready", "Stripe test payments are available only in Sandbox; they cannot authorize Mainnet settlement.", 409);
}
const inaccessible = () =>
  new TenantError("forbidden", "Verified payer access is required.", 403);
export async function owner(
  c: TenantContext,
  p: SenderPresence,
  provider: Stripe,
) {
  requireTestPaymentNetwork(c);
  if (provider.binding.workspace !== p.workspace.id) throw inaccessible();
  return proveSender(c, p);
}
const reviewKey = (draft: string, prior: Payment | null) =>
  digest({ draft, payment: prior ? toTerms(prior) : null });
export async function draftReview(
  db: DbExecutor,
  workspace: string,
  id: string,
) {
  const e = await readTenantEnvelope(db, workspace, id);
  if (
    e?.status !== "draft" ||
    e.recordVersion !== 2 ||
    (await readOwnTenantAgreement(db, workspace, id))
  )
    return null;
  const facts = await readAgreementFacts(id, db);
  if (!facts) return null;
  return {
    digest: reviewKey(
      await intakeDraftDigest(db, facts),
      await paymentForEnvelope(db, id),
    ),
    title: facts.envelope.title,
    sourceSha256: facts.envelope.sourcePdfHash,
    payers: facts.signers.map((g, i) => ({
      position: i + 1,
      id: g.id,
      name: g.name,
      email: g.email,
    })),
  };
}
export async function setTerms(
  c: TenantContext,
  p: SenderPresence,
  id: string,
  amount: number,
  iso: string,
  position: number,
  reviewed: { digest: string; payerId: string },
  provider: Stripe,
) {
  await owner(c, p, provider);
  const curr = currency.safeParse(iso);
  if (
    !curr.success ||
    !Number.isInteger(amount) ||
    amount < 100 ||
    amount > 99999999 ||
    !Number.isInteger(position) ||
    position < 1
  )
    throw hold("Choose a supported currency, amount and payer.");
  await provider.account();
  return withTransaction(async (tx) => {
    const e = await lockTenantEnvelope(tx, p.workspace.id, id);
    if (
      e?.status !== "draft" ||
      e.recordVersion !== 2 ||
      (await readOwnTenantAgreement(tx, p.workspace.id, id))
    )
      throw hold(
        "Payment terms can be set before this draft is recorded on Dual.",
      );
    const facts = await readAgreementFacts(id, tx),
      payer = facts?.signers[position - 1];
    if (!facts || !payer) throw hold("Choose a signer from this draft.");
    const check = await queryOne<{ ok: boolean }>(
      tx,
      "select require_email_code as ok from signers where id=$1 and envelope_id=$2",
      [payer.id, id],
    );
    if (!check?.ok) throw hold("The payer must verify their email to sign.");
    const draftHash = await intakeDraftDigest(tx, facts),
      prior = await paymentForEnvelope(tx, id);
    if (reviewed.payerId !== payer.id)
      throw hold(
        "The selected payer changed. Refresh the draft before saving.",
      );
    if (
      prior?.draft_digest === draftHash &&
      prior.payer_id === payer.id &&
      prior.position === position &&
      prior.amount === amount &&
      prior.currency === curr.data &&
      prior.account_id === provider.binding.account
    )
      return;
    if (reviewed.digest !== reviewKey(draftHash, prior))
      throw hold(
        "The draft or its payment terms changed. Refresh and review them before saving.",
      );
    await tx.query(
      `insert into dual_agreement_payments(id,workspace_id,envelope_id,payer_id,position,amount,currency,account_id,terms_salt,draft_digest,created_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
 on conflict(envelope_id) do update set payer_id=excluded.payer_id,position=excluded.position,amount=excluded.amount,currency=excluded.currency,account_id=excluded.account_id,draft_digest=excluded.draft_digest`,
      [
        randomUUID(),
        p.workspace.id,
        id,
        payer.id,
        position,
        amount,
        curr.data,
        provider.binding.account,
        randomBytes(24).toString("hex"),
        draftHash,
        c.now(),
      ],
    );
  }, c.database);
}
export async function withPaymentLock<T>(
  c: TenantContext,
  id: string,
  run: (db: DbExecutor) => Promise<T>,
) {
  const db = await c.database.connect();
  let locked = false,
    discard = false;
  try {
    locked =
      (
        await queryOne<{ ok: boolean }>(
          db,
          "select pg_try_advisory_lock(hashtextextended($1,44)) as ok",
          ["payment:" + id],
        )
      )?.ok === true;
    if (!locked) throw hold("A payment check is running. Try again shortly.");
    return await run(db);
  } finally {
    try {
      if (locked)
        await db.query("select pg_advisory_unlock(hashtextextended($1,44))", [
          "payment:" + id,
        ]);
    } catch {
      discard = true;
    }
    db.release(discard);
  }
}
type Payer = {
  id: string;
  email: string;
  name: string;
  signed: boolean;
  nonce: string;
  token_hash: string;
};
export async function payerIdentity(
  c: TenantContext,
  db: DbExecutor,
  p: Payment,
) {
  const row = await queryOne<
    Payer & { manifest: Buffer; manifest_sha256: string }
  >(
    db,
    `select s.id,s.name,s.email,s.status='signed' and s.signed_at is not null as signed,i.token_nonce as nonce,i.token_sha256 as token_hash,a.manifest,a.manifest_sha256 from dual_tenant_invitations i join dual_tenant_agreements a on a.envelope_id=i.envelope_id join signers s on s.id=i.signer_id and s.envelope_id=i.envelope_id
 where i.envelope_id=$1 and i.position=$2 and i.signer_id=$3 and i.state='sent' and s.require_email_code`,
    [p.envelope_id, p.position, p.payer_id],
  );
  if (
    !row ||
    hashOpaqueToken(
      deriveInvitationToken(c.key, {
        envelopeId: p.envelope_id,
        signerId: row.id,
        position: p.position,
        nonce: row.nonce,
      }),
    ) !== row.token_hash
  )
    throw inaccessible();
  const frozen = JSON.parse(Buffer.from(row.manifest).toString("utf8"));
  const signer = frozen.signers?.[p.position - 1];
  if (
    sha256Hex(row.manifest) !== row.manifest_sha256 ||
    !frozen.payment ||
    digest(frozen.payment) !== digest(toTerms(p)) ||
    signer?.position !== p.position ||
    signer.name !== row.name ||
    signer.email !== row.email ||
    signer.require_email_code !== true
  )
    throw inaccessible();
  return row;
}
export const paymentAuthHash = (p: Payment) =>
  digest([
    "signudoc/payer-access/v1",
    p.id,
    p.terms_salt,
    p.payer_id,
    p.draft_digest,
  ]);
export function authorizePayer(
  p: Payment,
  payer: Payer,
  cookies: string | null,
  now: number,
) {
  if (!payer.signed) throw inaccessible();
  const allowed = [payer.token_hash, paymentAuthHash(p)].some((h) =>
    readVerifiedMethods(
      h,
      readCookie(cookies, verificationCookieName(h)),
      Math.floor(now / 1000),
    ).includes("email_code"),
  );
  if (!allowed) throw inaccessible();
}
export async function viaToken(c: TenantContext, token: string) {
  if (token.length > 256) return null;
  const ready = await queryOne<{ ok: boolean }>(
    c.database,
    "select to_regclass('public.dual_agreement_payments') is not null as ok",
  );
  if (!ready?.ok) return null;
  const rows = await c.database.query<
    Payment & { viewer_id: string; viewer_signed: boolean }
  >(
    `select p.*,i.signer_id as viewer_id,s.status='signed' as viewer_signed from dual_agreement_payments p join dual_tenant_invitations i on i.envelope_id=p.envelope_id join signers s on s.id=i.signer_id and s.envelope_id=i.envelope_id where i.token_sha256=$1 and i.state='sent' limit 2`,
    [hashOpaqueToken(token)],
  );
  return rows.rowCount === 1 ? rows.rows[0]! : null;
}
export async function disclosure(
  c: TenantContext,
  token: string,
  verifiedEnvelope?: string,
) {
  const p = await viaToken(c, token);
  if (!p) {
    if (
      verifiedEnvelope &&
      (await frozenTermsExist(c.database, verifiedEnvelope))
    )
      throw hold(
        "The signing invitation and frozen payment terms could not both be verified.",
      );
    return null;
  }
  if (verifiedEnvelope && p.envelope_id !== verifiedEnvelope)
    throw inaccessible();
  const a = await readOwnTenantAgreement(
    c.database,
    p.workspace_id,
    p.envelope_id,
  );
  if (
    !a ||
    sha256Hex(a.manifest) !== a.manifestSha256 ||
    digest(JSON.parse(Buffer.from(a.manifest).toString("utf8")).payment) !==
      digest(toTerms(p))
  )
    throw hold("The agreement payment terms could not be verified.");
  return {
    id: p.id,
    signed: p.viewer_signed,
    payer: p.viewer_id === p.payer_id,
    position: p.position,
    amount: p.amount,
    currency: p.currency,
  };
}
export async function provePaymentCompletion(
  c: TenantContext,
  db: DbExecutor,
  p: Payment,
  provider: Stripe,
) {
  if (
    provider.binding.workspace !== p.workspace_id ||
    provider.binding.account !== p.account_id
  )
    throw inaccessible();
  const a = await readOwnTenantAgreement(db, p.workspace_id, p.envelope_id),
    e = await readTenantEnvelope(db, p.workspace_id, p.envelope_id);
  if (
    !a?.completionReleasedAt ||
    !a.objectId ||
    e?.status !== "completed" ||
    !a.registration
  )
    throw hold(
      "Payment opens after the signed PDF and Dual completion are verified.",
    );
  const frozen = termsSchema.safeParse(
    JSON.parse(Buffer.from(a.manifest).toString("utf8")).payment,
  );
  if (
    !frozen.success ||
    digest(frozen.data) !== digest(toTerms(p)) ||
    sha256Hex(a.manifest) !== a.manifestSha256
  )
    throw hold("The frozen payment terms do not match this agreement.");
  const proof = await proveSignedAgreement(c, c.storage(), {
    agreement: a,
    envelopeId: p.envelope_id,
    signedPdfKey: e.signedPdfKey,
    workspaceId: p.workspace_id,
  });
  if (proof.outcome !== "pass" || !proof.completion)
    throw hold(
      "The sealed PDF and final Dual action could not both be verified.",
    );
  const payer = await payerIdentity(c, db, p);
  if (!payer.signed) throw inaccessible();
  const core = {
    agreement_object_id: a.objectId,
    completion_action_id: proof.completion.actionId,
    manifest_sha256: a.manifestSha256,
    sealed_pdf_sha256: proof.completion.finalSha256,
    terms_sha256: digest(frozen.data),
  };
  const target: Target = {
    id: p.id,
    amount: p.amount,
    currency: p.currency,
    email: payer.email,
    returnUrl: p.return_url ?? provider.binding.app + "/payments/" + p.id,
    metadata: { payment_id: p.id, purpose_sha256: digest(core) },
  };
  return { a, core, target, payer };
}
export async function checkout(
  c: TenantContext,
  id: string,
  cookies: string | null,
  provider: Stripe,
) {
  requireTestPaymentNetwork(c);
  return withPaymentLock(c, id, async (db) => {
    const p = await readPayment(db, id);
    if (!p) throw inaccessible();
    const payer = await payerIdentity(c, db, p);
    authorizePayer(p, payer, cookies, c.now());
    const { target } = await provePaymentCompletion(c, db, p, provider);
    await provider.account();
    let session = p.session_id;
    if (!session) {
      if (
        p.checkout_attempted_at !== null &&
        (c.now() < p.checkout_attempted_at ||
          c.now() - p.checkout_attempted_at >= 23 * 3600000)
      )
        throw hold(
          "The Checkout creation window has closed. The saved payment needs reconciliation.",
        );
      let key = p.checkout_idempotency_key;
      if (p.checkout_wire_version === null) {
        if (key !== null)
          throw hold("The saved Checkout attempt needs reconciliation.");
        if (p.checkout_attempted_at !== null) {
          if (!p.return_url)
            throw hold("The original Checkout return URL is missing.");
          session = await provider.recoverLegacy(target);
        }
        if (!session) {
          key = checkoutKey(id, p.checkout_attempted_at !== null);
          const claimed = await db.query(
            `update dual_agreement_payments set
               checkout_attempted_at=coalesce(checkout_attempted_at,$2),
               return_url=coalesce(return_url,$3),
               checkout_wire_version=2, checkout_idempotency_key=$4
             where id=$1 and session_id is null and checkout_wire_version is null and checkout_idempotency_key is null`,
            [id, c.now(), target.returnUrl, key],
          );
          if (claimed.rowCount !== 1)
            throw hold("The saved Checkout attempt changed.");
        }
      } else if (
        p.checkout_wire_version !== 2 ||
        p.checkout_attempted_at === null ||
        !p.return_url
      )
        throw hold("The saved Checkout attempt needs reconciliation.");
      if (!session) {
        if (key === null) throw hold("The saved Checkout key is missing.");
        session = await provider.create(target, key);
      }
      await db.query(
        "update dual_agreement_payments set session_id=$2 where id=$1 and session_id is null",
        [p.id, session],
      );
    }
    const s = await provider.session(session, target);
    if (s.status !== "open" || s.payment_status !== "unpaid" || !s.url)
      throw hold("This Checkout session is closed. Check its payment status.");
    return s.url;
  });
}
async function paymentEvidence(
  c: TenantContext,
  db: DbExecutor,
  p: Payment,
  provider: Stripe,
) {
  if (!p.session_id) throw hold("No Checkout session has been opened.");
  const { a, core, target } = await provePaymentCompletion(c, db, p, provider);
  await provider.account();
  const session = await provider.session(p.session_id, target);
  if (session.status !== "complete" || session.payment_status !== "paid")
    return null;
  const receipt = await provider.receipt(session, target);
  const scope: PaymentScope = {
    schema: "signudoc-stripe-test-payment-v1",
    scope: "verified_payment",
    grant_id: p.id,
    organization_id: a.organizationId,
    workspace_sha256: digest(p.workspace_id),
    ...core,
    provider_receipt_sha256: digest(receipt),
  };
  return { scope, actor: a.ownerAddress, reference: a.businessRef };
}
export async function paymentStatus(
  c: TenantContext,
  db: DbExecutor,
  p: Payment,
  provider: Stripe,
) {
  if (!p.session_id) return { state: "awaiting_checkout" as const };
  const data = await paymentEvidence(c, db, p, provider);
  if (!data) return { state: "unpaid" as const };
  const event = await readEvent(db, p.id, "exercise", data.scope.schema);
  if (!event?.receipt) return { state: "awaiting_receipt" as const };
  if (
    event.actor !== data.actor ||
    digest(event.snapshot) !==
      digest({
        ...data.scope,
        event: "exercise",
        grant_object_id: "",
        grant_action_id: "",
      })
  )
    throw hold("The Dual receipt differs from this payment.");
  await proveEvent(c, event, event.receipt);
  return {
    state: "paid" as const,
    receipt: event.receipt,
    providerReceiptSha256: data.scope.provider_receipt_sha256,
    reference: data.reference,
    agreement: data.scope.agreement_object_id,
    completion: data.scope.completion_action_id,
    sealedSha256: data.scope.sealed_pdf_sha256,
  };
}
export async function recordPayment(
  c: TenantContext,
  presence: SenderPresence,
  eid: string,
  provider: Stripe,
) {
  const actor = await owner(c, presence, provider),
    p = await paymentForEnvelope(c.database, eid);
  if (!p || p.workspace_id !== presence.workspace.id) throw inaccessible();
  return withPaymentLock(c, p.id, async (db) => {
    const data = await paymentEvidence(c, db, p, provider);
    if (!data || data.actor !== actor.address)
      throw hold("The payer's exact successful test payment is required.");
    const check = async () => {
      const fresh = await owner(c, presence, provider),
        evidence = await paymentEvidence(c, db, p, provider);
      if (
        fresh.address !== data.actor ||
        !evidence ||
        digest(evidence.scope) !== digest(data.scope)
      )
        throw hold("The account or payment changed.");
    };
    await publishEvent(c, db, presence, {
      actor: actor.address,
      scope: data.scope,
      kind: "exercise",
      beforeDispatch: check,
    });
    return paymentStatus(c, db, p, provider);
  });
}
