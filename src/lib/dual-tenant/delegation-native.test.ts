import assert from "node:assert/strict";
import test from "node:test";

import { closureFingerprint } from "./delegation-native.ts";

const issuer = "0x" + "1".repeat(40);
const salt = "a".repeat(64);
const armed = {
  schema: "signudoc-closure-v1",
  event: "grant",
  decision: "armed",
  grant_id: "closure-id",
  agreement_object_id: "agreement-id",
  issued_state_hash: "b".repeat(64),
};

test("a private closure fingerprint is opaque, owner-bound and state-bound", () => {
  const fingerprint = closureFingerprint({ issuer, salt, snapshot: armed });
  assert.match(fingerprint, /^[a-f\d]{64}$/);
  assert.notEqual(
    fingerprint,
    closureFingerprint({ issuer, salt, snapshot: { ...armed, decision: "expired", event: "revoke" } }),
  );
  assert.notEqual(
    fingerprint,
    closureFingerprint({ issuer: "0x" + "2".repeat(40), salt, snapshot: armed }),
  );
  assert.notEqual(
    fingerprint,
    closureFingerprint({ issuer, salt: "c".repeat(64), snapshot: armed }),
  );
  assert.throws(() => closureFingerprint({ issuer: "not-a-wallet", salt, snapshot: armed }));
});


test("private closure fingerprints cannot be replayed between ledgers", () => {
  const opening = { issuer: "0x" + "1".repeat(40), salt: "a".repeat(64), snapshot: { schema: "signudoc-closure-v1", event: "grant" } };
  assert.notEqual(closureFingerprint(opening), closureFingerprint({ ...opening, network: "mainnet" }));
  assert.equal(closureFingerprint(opening), closureFingerprint({ ...opening, network: "sandbox" }));
});
