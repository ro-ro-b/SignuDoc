import { createHash, randomBytes } from "node:crypto";

// One-time connection codes. A provider hands one to a client's owner by
// whatever means they already use; SignuDoc never emails it. Twenty
// characters from a 32-letter alphabet without look-alikes (no I, O, 0 or 1)
// carry 100 random bits. Only a SHA-256 of the normalized code is stored,
// with its last four characters so that two codes can be told apart.

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LENGTH = 20;
const GROUP = 5;
const HASH_PURPOSE = "signudoc-managed-provider-invitation-v1";

export type InvitationCode = {
  /** Shown once, to the provider who asked for it. */
  code: string;
  hash: string;
  hint: string;
};

export function newInvitationCode(): InvitationCode {
  // 256 is a multiple of 32, so taking each byte modulo 32 is unbiased.
  const bytes = randomBytes(LENGTH);
  let raw = "";

  for (const byte of bytes) {
    raw += ALPHABET[byte % ALPHABET.length];
  }

  const groups: string[] = [];

  for (let index = 0; index < raw.length; index += GROUP) {
    groups.push(raw.slice(index, index + GROUP));
  }

  return { code: groups.join("-"), hash: hashCode(raw), hint: raw.slice(-4) };
}

/** The code's twenty letters, or null when it cannot be one of ours. */
export function normalizeInvitationCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 64) return null;

  const raw = value.toUpperCase().replace(/[\s-]/g, "");

  if (raw.length !== LENGTH) return null;

  for (const letter of raw) {
    if (!ALPHABET.includes(letter)) return null;
  }

  return raw;
}

export function hashCode(normalized: string): string {
  return createHash("sha256")
    .update(`${HASH_PURPOSE}:${normalized}`)
    .digest("hex");
}

/** The stored hash for what a client typed, or null when it is no code. */
export function invitationCodeHash(value: unknown): string | null {
  const normalized = normalizeInvitationCode(value);

  return normalized ? hashCode(normalized) : null;
}
