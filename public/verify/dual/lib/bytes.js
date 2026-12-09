/**
 * Small byte helpers shared by the checks. Nothing here touches the network.
 */

const HEX = '0123456789abcdef';

export function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
  return out;
}

/** Hex text to bytes, or null when it is not an even run of hex digits. */
export function fromHex(text) {
  if (text.length % 2 !== 0 || !/^[0-9A-Fa-f]*$/.test(text)) return null;
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Bytes as text, one character per byte (ISO 8859-1), so that an index into the text is an
 * offset into the file. TextDecoder's "latin1" is windows-1252 and would not keep that promise
 * for every byte, so the characters are built directly.
 */
export function latin1(bytes, start = 0, end = bytes.length) {
  let out = '';
  const step = 0x8000;
  for (let i = start; i < end; i += step) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(end, i + step)));
  }
  return out;
}

export function concatBytes(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

const DIGESTS = Object.freeze({ 'SHA-1': 20, 'SHA-256': 32, 'SHA-384': 48, 'SHA-512': 64 });

/** A digest with the browser's own implementation (Web Crypto). */
export async function digest(algorithm, bytes) {
  if (!Object.hasOwn(DIGESTS, algorithm)) throw new Error(`unsupported digest ${algorithm}`);
  return new Uint8Array(await globalThis.crypto.subtle.digest(algorithm, bytes));
}

export async function sha256Hex(bytes) {
  return toHex(await digest('SHA-256', bytes));
}
