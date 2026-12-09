import { openJson, sealJson } from "../dual-workspace/crypto.ts";
import { readVerifiedMethods } from "../signer-checks.ts";
import type { DbExecutor } from "../db/connection.ts";
import { queryOne } from "../db/connection.ts";
import {
  getSigningPayloadForToken,
  SigningVerificationRequiredError,
} from "../signing.ts";
import type { SigningPayload } from "../schemas/signing.ts";
import type { TenantContext } from "./context.ts";
import {
  browserTicket,
  withBrowser,
  unavailable,
  proveBrowserGrant,
} from "./integration.ts";

export const proofCookie = (id: string) => "__Host-sd-checked-" + id;
const proofPurpose = (hash: string) => "embedded-email-proof/v1|" + hash;
export function protectProof(
  c: TenantContext,
  id: string,
  hash: string,
  value: string | null,
) {
  if (!value || readVerifiedMethods(hash, value).join() !== "email_code")
    throw unavailable();
  return sealJson(c.key.key, value, id, proofPurpose(hash)).toString(
    "base64url",
  );
}
export function nativeProof(
  c: TenantContext,
  id: string,
  hash: string,
  sealed: string | null,
) {
  if (!sealed || sealed.length > 1024) return null;
  const proof = openJson(
    c.key.key,
    Buffer.from(sealed, "base64url"),
    id,
    proofPurpose(hash),
  );
  return typeof proof === "string" &&
    readVerifiedMethods(hash, proof).join() === "email_code"
    ? proof
    : null;
}
export function embeddedRecord(
  record: SigningPayload,
  id: string,
): SigningPayload {
  if (record.providerSignature || record.priorVersion) throw unavailable();
  const base = "/api/integrations/sign/" + id;
  return {
    ...record,
    documentUrl: base + "/document",
    consentUrl: base + "/consent",
    submitUrl: base + "/submit",
    declineUrl: base + "/decline",
    ...(record.progressUrl ? { progressUrl: base + "/progress" } : {}),
  };
}
export async function embeddedEntry(
  c: TenantContext,
  id: string,
  key: string | null,
  requestMeta: { ipAddress: string | null; userAgent: string | null },
  sealed: string | null = null,
) {
  return withBrowser(c, id, key, async (_db, token, t) => {
    try {
      const verified =
        t.email_verified && nativeProof(c, id, t.invitation_sha256, sealed);
      const record = await getSigningPayloadForToken(token, {
        database: c.database,
        requestMeta,
        verifiedMethods: verified ? ["email_code"] : [],
      });
      if (!verified) throw unavailable();
      return { record: embeddedRecord(record, id) };
    } catch (error) {
      if (
        error instanceof SigningVerificationRequiredError &&
        error.details.required.length === 1 &&
        error.details.required[0] === "email_code"
      )
        return { verification: error.details };
      throw error;
    }
  });
}
export async function completedEntry(
  c: TenantContext,
  id: string,
  key: string | null,
  sealed: string | null,
) {
  const t = await browserTicket(c, id, key);
  if (!t.email_verified || !nativeProof(c, id, t.invitation_sha256, sealed))
    throw unavailable();
  await proveBrowserGrant(c, t.grant_id);
  const row = await queryOne<{ title: string; business_ref: string }>(
    c.database,
    `select e.title,a.business_ref from envelopes e join dual_tenant_agreements a on a.envelope_id=e.id
    join signers s on s.envelope_id=e.id join dual_tenant_invitations i on i.signer_id=s.id and i.envelope_id=e.id
    where e.id=$1 and i.token_sha256=$2 and s.signed_at is not null and s.status='signed'`,
    [t.envelope_id, t.invitation_sha256],
  );
  if (!row) throw unavailable();
  return row;
}
export async function markEmailVerified(db: DbExecutor, id: string) {
  await db.query(
    "update dual_integration_tickets set email_verified=true where id=$1",
    [id],
  );
}
