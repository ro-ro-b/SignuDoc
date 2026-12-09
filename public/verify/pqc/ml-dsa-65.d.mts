export function generateKeyPair(): {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
};
export function sign(message: Uint8Array, secretKey: Uint8Array): Uint8Array;
export function verify(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
): boolean;
