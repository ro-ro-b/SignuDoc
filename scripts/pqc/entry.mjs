// Pure ML-DSA-65, with the FIPS 204 empty context. Algorithm and purpose binding
// are part of the signed receipt or the CMS signed attributes, respectively.
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export function generateKeyPair() {
  return ml_dsa65.keygen();
}

export function sign(message, secretKey) {
  return ml_dsa65.sign(message, secretKey);
}

export function verify(signature, message, publicKey) {
  if (signature.length !== 3309 || publicKey.length !== 1952) return false;
  return ml_dsa65.verify(signature, message, publicKey);
}
