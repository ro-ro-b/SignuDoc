import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { id, Signature, Wallet } from "ethers";

import { canonicalJson } from "../utils/canonical-json.ts";
import {
  buildWalletConsentTypedData,
  verifyWalletConsent,
  type WalletConsentScope,
} from "./wallet-consent.ts";

const wallet = Wallet.createRandom();
const other = Wallet.createRandom();
const now = 1795183200;
const scope: WalletConsentScope = {
  organizationId: "1".repeat(24),
  agreementObjectId: "2".repeat(24),
  issuedActionId: "Mint-aBc_009",
  manifestSha256: "a".repeat(64),
  documentSha256: "b".repeat(64),
  invitationSha256: "c".repeat(64),
  answersSha256: "d".repeat(64),
  signerPosition: 1,
  walletAddress: wallet.address,
  expiresAt: now + 300,
};

const payload = buildWalletConsentTypedData(scope);
const types = { AgreementConsent: payload.types.AgreementConsent };
const signed = () =>
  wallet.signTypedData(payload.domain, types, payload.message);

test("the wallet challenge is JSON-rpc compatible and the receipt has a stable SHA-256", async () => {
  const signature = await signed();
  const challenge = JSON.parse(JSON.stringify(payload));
  assert.equal(challenge.domain.name, "SignuDoc");
  assert.equal(challenge.domain.version, "1");
  assert.equal(challenge.domain.salt, id("https://api-sandbox.dual.network"));
  assert.equal(challenge.primaryType, "AgreementConsent");
  assert.equal(challenge.message.manifestSha256, "0x" + scope.manifestSha256);
  assert.equal(challenge.message.walletAddress, wallet.address.toLowerCase());
  assert.equal(challenge.message.expiresAt, scope.expiresAt);
  assert.match(
    challenge.message.purpose,
    /sign this agreement.*answers.*Dual Sandbox/,
  );
  assert.deepEqual(Object.keys(challenge.types), [
    "EIP712Domain",
    "AgreementConsent",
  ]);
  const receipt = verifyWalletConsent(scope, signature, now);
  assert.deepEqual(receipt.typedData, challenge);
  assert.deepEqual(receipt.scope, {
    ...scope,
    walletAddress: wallet.address.toLowerCase(),
  });
  assert.equal(receipt.signature, signature);
  assert.deepEqual(Object.keys(receipt).sort(), [
    "proofSha256",
    "schema",
    "scope",
    "signature",
    "typedData",
  ]);
  const { proofSha256, ...committed } = receipt;
  assert.equal(
    proofSha256,
    createHash("sha256").update(canonicalJson(committed)).digest("hex"),
  );
  const parityForm =
    signature.slice(0, -2) + (Signature.from(signature).yParity ? "01" : "00");
  const reordered = Object.fromEntries(
    Object.entries(scope).reverse(),
  ) as WalletConsentScope;
  assert.deepEqual(
    verifyWalletConsent(reordered, parityForm, now + 2),
    receipt,
  );
});

test("a signature is bound to every scope field, including the case of the exact issuance action", async () => {
  const signature = await signed();
  const substitutions: WalletConsentScope = {
    organizationId: "9".repeat(24),
    agreementObjectId: "8".repeat(24),
    issuedActionId: scope.issuedActionId.toLowerCase(),
    manifestSha256: "e".repeat(64),
    documentSha256: "e".repeat(64),
    invitationSha256: "e".repeat(64),
    answersSha256: "e".repeat(64),
    signerPosition: 10,
    walletAddress: other.address,
    expiresAt: scope.expiresAt + 1,
  };
  for (const [field, substitute] of Object.entries(substitutions)) {
    assert.throws(
      () =>
        verifyWalletConsent({ ...scope, [field]: substitute }, signature, now),
      /signature does not match/,
      field,
    );
  }
});

test("a different wallet, network, app, version, purpose or typed schema cannot authorize consent", async () => {
  const wrongWallet = await other.signTypedData(
    payload.domain,
    types,
    payload.message,
  );
  assert.throws(
    () => verifyWalletConsent(scope, wrongWallet, now),
    /signature does not match/,
  );
  for (const change of [
    { salt: id("https://api.dual.network") },
    { name: "Other App" },
    { version: "2" },
  ]) {
    const sig = await wallet.signTypedData(
      { ...payload.domain, ...change },
      types,
      payload.message,
    );
    assert.throws(
      () => verifyWalletConsent(scope, sig, now),
      /signature does not match/,
    );
  }
  const changedPurpose = await wallet.signTypedData(payload.domain, types, {
    ...payload.message,
    purpose: "Log in",
  });
  assert.throws(
    () => verifyWalletConsent(scope, changedPurpose, now),
    /signature does not match/,
  );
  const alternateSchema = await wallet.signTypedData(
    payload.domain,
    { AgreementConsent: [...types.AgreementConsent].reverse() },
    payload.message,
  );
  assert.throws(
    () => verifyWalletConsent(scope, alternateSchema, now),
    /signature does not match/,
  );
});

test("the deadline is exclusive and verification rejects a malformed clock", async () => {
  const sig = await signed();
  assert.doesNotThrow(() =>
    verifyWalletConsent(scope, sig, scope.expiresAt - 1),
  );
  for (const t of [
    scope.expiresAt,
    scope.expiresAt + 1,
    now * 1000,
    NaN,
    -1,
    0.5,
  ]) {
    assert.throws(
      () => verifyWalletConsent(scope, sig, t),
      /expired|verification time/,
    );
  }
});

test("scope validation rejects malformed or additional fields before building a challenge", () => {
  for (const mutation of [
    { organizationId: "" },
    { agreementObjectId: "invalid" },
    { issuedActionId: " Mint-aBc_009" },
    { documentSha256: "A".repeat(64) },
    { answersSha256: "0x" + scope.answersSha256 },
    { invitationSha256: undefined },
    { signerPosition: 0 },
    { signerPosition: 11 },
    { signerPosition: 1.5 },
    { expiresAt: now * 1000 },
    { expiresAt: 1.5 },
    { walletAddress: "0x123" },
    { walletAddress: "0x" + "0".repeat(40) },
    { domain: "elsewhere" },
  ]) {
    assert.throws(
      () =>
        buildWalletConsentTypedData({
          ...scope,
          ...mutation,
        } as WalletConsentScope),
      /consent details are invalid/,
    );
  }
});

test("malformed and high-s signatures are rejected", async () => {
  const sig = await signed();
  const parsed = Signature.from(sig);
  const order = BigInt(
    "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141",
  );
  const highS = (order - BigInt(parsed.s)).toString(16).padStart(64, "0");
  const malleated = parsed.r + highS + (parsed.yParity ? "1b" : "1c");
  for (const invalid of [
    null,
    {},
    "0x123",
    parsed.compactSerialized,
    sig.slice(0, -2) + "ff",
    "0x" + "0".repeat(128) + "1b",
    malleated,
  ]) {
    assert.throws(
      () => verifyWalletConsent(scope, invalid, now),
      /signature does not match/,
    );
  }
});


test("Mainnet wallet consent has its own domain and cannot replay a Sandbox signature", async () => {
  const live = { ...scope, network: "mainnet" as const };
  const challenge = buildWalletConsentTypedData(live);
  assert.equal(challenge.domain.salt, id("https://api.dual.network"));
  assert.match(challenge.message.purpose, /Dual Mainnet/);
  const signature = await wallet.signTypedData(challenge.domain, { AgreementConsent: challenge.types.AgreementConsent }, challenge.message);
  assert.equal(verifyWalletConsent(live, signature, now).scope.network, "mainnet");
  assert.throws(() => verifyWalletConsent(scope, signature, now), /does not match/);
  assert.throws(() => verifyWalletConsent(live, "0x00", now), /does not match/);
  const sandboxSignature = await signed();
  assert.throws(() => verifyWalletConsent(live, sandboxSignature, now), /does not match/);
});
