import { createHash, createHmac, hkdfSync } from "node:crypto";

import { openJson, sealJson } from "../dual-workspace/crypto.ts";

// The secrets tenant sending keeps between requests, encrypted at rest.
//
// - The agreement's Dual API key ("authority"): the one credential the app
//   holds for the writes made after the sender has left. Dual returns it
//   once; it is sealed in the same request and never shown, logged or put in
//   a URL. It is cleared when the agreement ends.
// - The sender's own notification address, so the completion and decline
//   notices reach them without keeping their session.
//
// The key is a subkey of the workspace key (HKDF-SHA256 with a label of its
// own), so it is never the key sessions are sealed with. Each sealed value
// is bound, through AES-GCM's additional data, to its envelope row, the
// sender organization and (for the authority) Dual's id of that key: copied
// into another row, or presented for another organization or key, it does
// not open. Rotating DUAL_WORKSPACE_SECRET makes every sealed authority
// unreadable; the app then fails closed and the sender renews it.
//
// owner-update-v2 invitation links are not kept at all, sealed or not: each
// one's token is derived again when it is sent, with HMAC-SHA256 under a
// subkey of its own (another HKDF label), from the envelope, the guest, their
// position and a random nonce kept with the invitation. Only its SHA-256 is
// stored. After DUAL_WORKSPACE_SECRET rotates, the link derived no longer
// matches, and the invitation is held rather than sent with another one.

const TENANT_KEY_SALT = "signudoc-dual-tenant";
const TENANT_KEY_INFO = "signudoc/dual-tenant/sealed-authority/v1";
const TENANT_KEY_ID_LABEL = "signudoc/dual-tenant/key-id/v1|";
const INVITATION_KEY_INFO = "signudoc/dual-tenant/invitation-token/v1";
const INVITATION_LABEL = "signudoc/dual-tenant/invitation/v2|";

export type TenantKey = { key: Buffer; keyId: string };

export function deriveTenantKey(workspaceKey: Buffer): TenantKey {
  const key = Buffer.from(
    hkdfSync("sha256", workspaceKey, TENANT_KEY_SALT, TENANT_KEY_INFO, 32),
  );
  const keyId = createHash("sha256")
    .update(TENANT_KEY_ID_LABEL)
    .update(key)
    .digest("hex")
    .slice(0, 16);

  return { key, keyId };
}

type AuthorityBinding = {
  authorityKeyId: string;
  envelopeId: string;
  organizationId: string;
};

const authorityPurpose = (binding: AuthorityBinding) =>
  `tenant-authority|${binding.organizationId}|${binding.authorityKeyId}`;

/** Seals the agreement's API key secret for one row, organization and key. */
export function sealAuthority(
  key: TenantKey,
  secret: string,
  binding: AuthorityBinding,
): Buffer {
  return sealJson(
    key.key,
    { secret, v: 1 },
    binding.envelopeId,
    authorityPurpose(binding),
  );
}

/** The secret, or null when it does not open for exactly this binding. */
export function openAuthority(
  key: TenantKey,
  sealed: Buffer | null,
  binding: AuthorityBinding,
): string | null {
  if (!sealed) {
    return null;
  }

  const value = openJson(
    key.key,
    sealed,
    binding.envelopeId,
    authorityPurpose(binding),
  );

  return typeof value === "object" &&
    value !== null &&
    "v" in value &&
    value.v === 1 &&
    "secret" in value &&
    typeof value.secret === "string" &&
    value.secret.length > 0
    ? value.secret
    : null;
}

/**
 * The bearer token of an owner-update-v2 guest's signing link: the same
 * every time it is derived for the same invitation, and nothing anyone can
 * derive without the workspace secret. 32 bytes, base64url, like every other
 * signing token.
 */
export function deriveInvitationToken(
  key: TenantKey,
  binding: { envelopeId: string; nonce: string; position: number; signerId: string },
): string {
  const subkey = Buffer.from(
    hkdfSync("sha256", key.key, TENANT_KEY_SALT, INVITATION_KEY_INFO, 32),
  );

  return createHmac("sha256", subkey)
    .update(
      `${INVITATION_LABEL}${binding.envelopeId}|${binding.signerId}|${String(binding.position)}|${binding.nonce}`,
    )
    .digest("base64url");
}

type ContactBinding = { envelopeId: string; organizationId: string };

const contactPurpose = (binding: ContactBinding) =>
  `tenant-contact|${binding.organizationId}`;

export function sealContact(
  key: TenantKey,
  email: string,
  binding: ContactBinding,
): Buffer {
  return sealJson(
    key.key,
    { email, v: 1 },
    binding.envelopeId,
    contactPurpose(binding),
  );
}

export function openContact(
  key: TenantKey,
  sealed: Buffer | null,
  binding: ContactBinding,
): string | null {
  if (!sealed) {
    return null;
  }

  const value = openJson(
    key.key,
    sealed,
    binding.envelopeId,
    contactPurpose(binding),
  );

  return typeof value === "object" &&
    value !== null &&
    "email" in value &&
    typeof value.email === "string" &&
    /^[^@\s]+@[^@\s]+$/.test(value.email)
    ? value.email
    : null;
}
