import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { withTransaction } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";
import {
  beginGatedTestSettlement,
  commitAcceptedOffer,
  createSpendMandate,
  readSpendMandate,
  revokeSpendMandate,
  SpendError,
} from "./store.ts";

test("owner authority is replay-safe, limit-bound, revocable, concurrent and only test-settles a committed accepted offer", async () => {
  const db = await openTestDatabase();
  const commitOffer = (input: Parameters<typeof commitAcceptedOffer>[1]) =>
    withTransaction((client) => commitAcceptedOffer(client, input), db);
  const workspace = "spend-" + randomUUID(),
    buyer = "buyer-public-key";
  try {
    const authority = await createSpendMandate(db, {
      workspaceId: workspace,
      buyerPublicKey: buyer,
      limitMinor: 1000,
      currency: "AUD",
    });
    const first = {
      spendingAuthorityId: authority.id,
      jobId: randomUUID(),
      offerHash: "offer-1",
      buyerPublicKey: buyer,
      amountMinor: 600,
      currency: "AUD",
      // This table deliberately keeps idempotency keys globally unique.  A
      // per-test key keeps the replay assertion isolated when the shared DB
      // suite has previously exercised this fixture.
      idempotencyKey: "commit-" + randomUUID(),
    };
    const committed = await commitOffer(first);
    assert.equal((await commitOffer(first)).id, committed.id);
    await assert.rejects(
      () =>
        commitOffer({
          ...first,
          jobId: randomUUID(),
          offerHash: "over",
          amountMinor: 500,
          idempotencyKey: first.idempotencyKey + "-over",
        }),
      (e: unknown) => e instanceof SpendError && e.status === 409,
    );
    const concurrent = Array.from({ length: 2 }, (_, i) =>
      commitOffer({
        ...first,
        jobId: randomUUID(),
        offerHash: "race-" + i,
        amountMinor: 400,
        idempotencyKey: first.idempotencyKey + "-race-" + i,
      }),
    );
    const attempts = await Promise.allSettled(concurrent);
    assert.equal(attempts.filter((x) => x.status === "fulfilled").length, 1);
    const rejected = attempts.find((attempt) => attempt.status === "rejected");
    assert.ok(rejected?.reason instanceof SpendError);
    assert.equal(rejected.reason.status, 409);
    assert.match(rejected.reason.message, /exceeds the owner-set spending limit/);
    assert.equal(
      (await readSpendMandate(db, authority.id))?.committedMinor,
      authority.limitMinor,
    );
    await assert.rejects(
      () =>
        beginGatedTestSettlement(db, {
          spendingAuthorityId: authority.id,
          jobId: randomUUID(),
          offerHash: "none",
          deliveryAcceptanceHash: "delivery",
          idempotencyKey: "x",
        }),
      /No committed/,
    );
    const settled = await beginGatedTestSettlement(db, {
      spendingAuthorityId: authority.id,
      jobId: first.jobId,
      offerHash: first.offerHash,
      deliveryAcceptanceHash: "delivery-accept",
      idempotencyKey: first.idempotencyKey,
    });
    assert.equal(settled.state, "test_settled");
    assert.equal(
      (
        await beginGatedTestSettlement(db, {
          spendingAuthorityId: authority.id,
          jobId: first.jobId,
          offerHash: first.offerHash,
          deliveryAcceptanceHash: "delivery-accept",
          idempotencyKey: first.idempotencyKey,
        })
      ).id,
      committed.id,
    );
    await revokeSpendMandate(db, {
      workspaceId: workspace,
      authorityId: authority.id,
    });
    await assert.rejects(
      () =>
        commitOffer({
          ...first,
          jobId: randomUUID(),
          offerHash: "after-revoke",
          amountMinor: 1,
          idempotencyKey: first.idempotencyKey + "-revoked",
        }),
      /No active/,
    );
  } finally {
    await db.end();
  }
});
