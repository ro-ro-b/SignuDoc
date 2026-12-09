import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from "node:crypto";

// The sealed part of a workspace session: Dual's access and refresh tokens
// and the person's email, encrypted at rest with AES-256-GCM.
//
// The key is derived (HKDF-SHA256) with a label of its own, from either a
// dedicated secret or the app's auth secret, so it is never a key anything
// else uses. Each sealed value is bound to its row and its purpose through
// the additional data, so a value copied into another row does not open.
//
// The cookie the browser holds is a random value. Only its SHA-256 is
// stored, so the database alone cannot be used to take a session over.

const KEY_SALT = "signudoc-dual-workspace";
const KEY_INFO = "signudoc/dual-workspace/sealed-session/v1";
const KEY_ID_LABEL = "signudoc/dual-workspace/key-id/v1|";
const FORMAT_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function deriveWorkspaceKey(material: string): {
  key: Buffer;
  keyId: string;
} {
  const key = Buffer.from(hkdfSync("sha256", material, KEY_SALT, KEY_INFO, 32));
  const keyId = createHash("sha256")
    .update(KEY_ID_LABEL)
    .update(key)
    .digest("hex")
    .slice(0, 16);

  return { key, keyId };
}

function additionalData(rowId: string, purpose: string): Buffer {
  return Buffer.from(`signudoc-dual-workspace|v1|${purpose}|${rowId}`, "utf8");
}

/** Encrypts a JSON value for one row and one purpose. */
export function sealJson(
  key: Buffer,
  value: unknown,
  rowId: string,
  purpose: string,
): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);

  cipher.setAAD(additionalData(rowId, purpose));

  const body = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]);

  return Buffer.concat([
    Buffer.from([FORMAT_VERSION]),
    iv,
    cipher.getAuthTag(),
    body,
  ]);
}

/** Decrypts what sealJson made for the same row and purpose, or returns null. */
export function openJson(
  key: Buffer,
  sealed: Buffer,
  rowId: string,
  purpose: string,
): unknown {
  if (
    sealed.length < 1 + IV_BYTES + TAG_BYTES ||
    sealed[0] !== FORMAT_VERSION
  ) {
    return null;
  }

  try {
    const iv = sealed.subarray(1, 1 + IV_BYTES);
    const tag = sealed.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
    const body = sealed.subarray(1 + IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);

    decipher.setAAD(additionalData(rowId, purpose));
    decipher.setAuthTag(tag);

    const text = Buffer.concat([
      decipher.update(body),
      decipher.final(),
    ]).toString("utf8");

    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** A new session cookie value: 32 random bytes, base64url. */
export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function isWellFormedSessionToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** What is stored for a session cookie: its SHA-256, never the value. */
export function sessionIdFor(token: string): string {
  return createHash("sha256")
    .update(`signudoc-dual-workspace-session|${token}`)
    .digest("hex");
}

/** A short, non-reversible name for log lines. */
export function logRef(value: string): string {
  return createHash("sha256")
    .update(`signudoc-dual-workspace-log|${value}`)
    .digest("hex")
    .slice(0, 12);
}

export function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}
