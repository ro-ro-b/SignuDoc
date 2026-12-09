import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { test } from "node:test";
import { openTestDatabase } from "../db/test-database.ts";
import { appendBriefEvent, BriefRequestError, readBrief } from "./store.ts";
import { makeEvent } from "../../../scripts/agent-briefs/protocol.mjs";

test("concurrent counters commit one revision, and exact replays after acceptance return that same order", async () => {
  const db = await openTestDatabase();
  const jobId = randomUUID();
  const keys = () =>
    generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
  const buyer = keys(),
    seller = keys(),
    submit = (event: ReturnType<typeof makeEvent>) =>
      appendBriefEvent(event, db);
  try {
    const brief = makeEvent(
      {
        jobId,
        type: "brief",
        previousHash: null,
        body: {
          title: "Fictional register",
          request: "Review sample names",
          deliverable: "A CSV of corrections",
          acceptanceCriteria: ["Retain each input ID"],
          pricing: "paid",
          sellerPublicKey: seller.publicKey,
          publicDemo: true,
        },
      },
      buyer.privateKey,
    );
    await Promise.all([submit(brief), submit(brief)]);
    const proposal = (amountMinor: number) => ({
      amountMinor,
      currency: "AUD",
      terms: "Review every row",
    });
    const offer = makeEvent(
      { jobId, type: "offer", previousHash: brief.hash, body: proposal(2900) },
      seller.privateKey,
    );
    await submit(offer);
    const counters = [2600, 2700].map((amount) =>
      makeEvent(
        {
          jobId,
          type: "counter",
          previousHash: offer.hash,
          body: proposal(amount),
        },
        buyer.privateKey,
      ),
    );
    const attempts = await Promise.allSettled(counters.map(submit));
    assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
    assert(
      attempts.some(
        (a) =>
          a.status === "rejected" &&
          a.reason instanceof BriefRequestError &&
          a.reason.status === 409,
      ),
    );
    const current = await readBrief(jobId, db);
    const accept = makeEvent(
      {
        jobId,
        type: "accept",
        previousHash: current.latestHash,
        body: { offerHash: current.latestHash },
      },
      seller.privateKey,
    );
    const accepted = await submit(accept);
    assert.equal(accepted.acceptedOfferHash, current.latestHash);
    assert.deepEqual(await submit(offer), accepted);
    assert.deepEqual(await submit(accept), accepted);
    assert.equal((await readBrief(jobId, db)).events.length, 4);
  } finally {
    await db.end();
  }
});
