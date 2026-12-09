import assert from "node:assert/strict";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
} from "node:crypto";
import test from "node:test";
import { makeEvent, verifyHistory } from "./protocol.mjs";

const pem = () =>
  generateKeyPairSync("ed25519")
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
const buyer = pem(),
  seller = pem(),
  intruder = pem();
const jobId = "c1f9ed50-2b0e-4c91-9e9a-54b4b38f2fa1";
const publicKey = (privateKeyPem) =>
  createPublicKey(createPrivateKey(privateKeyPem))
    .export({ type: "spki", format: "pem" })
    .toString();
const sellerPublicKey = publicKey(seller);
const brief = () =>
  makeEvent(
    {
      jobId,
      type: "brief",
      previousHash: null,
      body: {
        title: "Fictional public pilot",
        request: "Prepare a fictional Sandbox agreement.",
        deliverable: "Sandbox PDF",
        acceptanceCriteria: ["Both fictional signers appear"],
        pricing: "paid",
        sellerPublicKey,
        publicDemo: true,
      },
    },
    buyer,
  );
const offer = (first) =>
  makeEvent(
    {
      jobId,
      type: "offer",
      previousHash: first.hash,
      body: {
        amountMinor: 12500,
        currency: "AUD",
        terms: "Fixed fictional pilot fee.",
      },
    },
    seller,
  );

test("reduces an open brief, negotiation and accepted offer", () => {
  const first = brief();
  assert.equal(verifyHistory([first]).status, "open");
  const proposed = offer(first);
  assert.deepEqual(verifyHistory([first, proposed]).offer, {
    amountMinor: 12500,
    currency: "AUD",
    terms: "Fixed fictional pilot fee.",
    eventHash: proposed.hash,
    author: "seller",
  });
  const counter = makeEvent(
    {
      jobId,
      type: "counter",
      previousHash: proposed.hash,
      body: {
        amountMinor: 10000,
        currency: "AUD",
        terms: "Fictional counter proposal.",
      },
    },
    buyer,
  );
  const accept = makeEvent(
    {
      jobId,
      type: "accept",
      previousHash: counter.hash,
      body: { offerHash: counter.hash },
    },
    seller,
  );
  const reduced = verifyHistory([first, proposed, counter, accept]);
  assert.equal(reduced.status, "accepted");
  assert.equal(reduced.acceptedOfferHash, counter.hash);
  assert.equal(reduced.offer.author, "buyer");
});

test("rejects altered, stale, cross-job and wrong-actor events", () => {
  const first = brief(),
    proposed = offer(first);
  assert.throws(
    () =>
      verifyHistory([{ ...first, body: { ...first.body, title: "altered" } }]),
    /hash/,
  );
  const stale = makeEvent(
    {
      jobId,
      type: "counter",
      previousHash: first.hash,
      body: { amountMinor: 10000, currency: "AUD", terms: "stale" },
    },
    buyer,
  );
  assert.throws(() => verifyHistory([first, proposed, stale]), /previousHash/);
  const cross = makeEvent(
    {
      jobId: "bc7e03c8-a65f-4d99-9abb-c5a0bd3d5281",
      type: "counter",
      previousHash: proposed.hash,
      body: { amountMinor: 10000, currency: "AUD", terms: "cross" },
    },
    buyer,
  );
  assert.throws(() => verifyHistory([first, proposed, cross]), /jobId/);
  const wrong = makeEvent(
    {
      jobId,
      type: "accept",
      previousHash: proposed.hash,
      body: { offerHash: proposed.hash },
    },
    intruder,
  );
  assert.throws(
    () => verifyHistory([first, proposed, wrong]),
    /opposite party/,
  );
});

test("allows independently created briefs and enforces paid and unpaid amount rules", () => {
  const anotherJob = "a19d6294-1e0d-405f-91db-6fd597ce386a";
  const otherSeller = pem();
  const otherSellerPublic = publicKey(otherSeller);
  const otherBrief = makeEvent(
    {
      jobId: anotherJob,
      type: "brief",
      previousHash: null,
      body: {
        title: "Another fictional pilot",
        request: "A different request",
        deliverable: "A result",
        acceptanceCriteria: ["A criterion"],
        pricing: "unpaid",
        sellerPublicKey: otherSellerPublic,
        publicDemo: true,
      },
    },
    buyer,
  );
  assert.equal(verifyHistory([otherBrief]).status, "open");
  const zeroPaid = makeEvent(
    {
      jobId,
      type: "offer",
      previousHash: brief().hash,
      body: { amountMinor: 0, currency: "AUD", terms: "invalid" },
    },
    seller,
  );
  const first = brief();
  const boundZero = { ...zeroPaid, previousHash: first.hash };
  // Changing an event invalidates its signature; create the valid zero-paid event on this history.
  const validlySignedZero = makeEvent(
    {
      jobId,
      type: "offer",
      previousHash: first.hash,
      body: { amountMinor: 0, currency: "AUD", terms: "invalid" },
    },
    seller,
  );
  assert.throws(() => verifyHistory([first, validlySignedZero]), /pricing/);
  const unpaidOffer = makeEvent(
    {
      jobId: anotherJob,
      type: "offer",
      previousHash: otherBrief.hash,
      body: {
        amountMinor: 0,
        currency: "AUD",
        terms: "Fictional unpaid collaboration.",
      },
    },
    otherSeller,
  );
  assert.equal(verifyHistory([otherBrief, unpaidOffer]).offer.amountMinor, 0);
  void boundZero;
});

test("buyer selects one of two independently signed seller offers then accepts a bounded delivery", () => {
  const secondSeller = pem();
  const first = makeEvent({ jobId, type: "brief", previousHash: null, body: { ...brief().body, sellerPublicKeys: [sellerPublicKey, publicKey(secondSeller)] } }, buyer);
  const one = makeEvent({ jobId, type: "offer", previousHash: first.hash, body: { amountMinor: 1200, currency: "AUD", terms: "Seller one" } }, seller);
  const two = makeEvent({ jobId, type: "offer", previousHash: one.hash, body: { amountMinor: 1000, currency: "AUD", terms: "Seller two" } }, secondSeller);
  const accepted = makeEvent({ jobId, type: "accept", previousHash: two.hash, body: { offerHash: one.hash } }, buyer);
  const delivery = makeEvent({ jobId, type: "delivery", previousHash: accepted.hash, body: { offerHash: one.hash, artifactName: "fictional.txt", mimeType: "text/plain", bytesBase64: Buffer.from("fictional only").toString("base64"), criteria: [true] } }, seller);
  const final = makeEvent({ jobId, type: "accept_delivery", previousHash: delivery.hash, body: { deliveryHash: delivery.hash } }, buyer);
  const state = verifyHistory([first, one, two, accepted, delivery, final]);
  assert.equal(state.selectedSellerPublicKey, sellerPublicKey);
  assert.equal(state.acceptedDeliveryHash, delivery.hash);
  assert.equal(state.offers.length, 2);
});
