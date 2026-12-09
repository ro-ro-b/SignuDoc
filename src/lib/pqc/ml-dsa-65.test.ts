import assert from "node:assert/strict";
import {
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { test } from "node:test";
import * as pq from "../../../public/verify/pqc/ml-dsa-65.mjs";
import vector from "./nist-ml-dsa-65.json" with { type: "json" };

// RFC 9881 SubjectPublicKeyInfo prefix for a 1,952-byte ML-DSA-65 key.
const spki = Buffer.from("308207b2300b0609608648016503040312038207a100", "hex");

test("the public verifier accepts the NIST FIPS 204 sample and detects changed input", () => {
  const message = Buffer.from(vector.message, "base64");
  const signature = Buffer.from(vector.signature, "base64");
  const key = Buffer.from(vector.pk, "base64");
  assert.equal(pq.verify(signature, message, key), true);
  message[0] ^= 1;
  assert.equal(pq.verify(signature, message, key), false);
});

test("SignuDoc and OpenSSL verify each other's pure ML-DSA-65 signatures", () => {
  const message = Buffer.from("SignuDoc document verifier interoperability");
  const local = pq.generateKeyPair();
  const localPublic = createPublicKey({
    key: Buffer.concat([spki, local.publicKey]),
    format: "der",
    type: "spki",
  });
  assert.equal(
    verify(null, message, localPublic, pq.sign(message, local.secretKey)),
    true,
  );
  const native = generateKeyPairSync("ml-dsa-65");
  const nativeDer = native.publicKey.export({ format: "der", type: "spki" });
  assert.deepEqual(nativeDer.subarray(0, spki.length), spki);
  const signature = sign(null, message, native.privateKey);
  assert.equal(
    pq.verify(signature, message, nativeDer.subarray(spki.length)),
    true,
  );
  assert.equal(pq.verify(signature, message, local.publicKey), false);
  assert.equal(
    pq.verify(signature.subarray(1), message, local.publicKey),
    false,
  );
});
