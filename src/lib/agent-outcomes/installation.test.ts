import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { DbPool } from "../db/connection.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { deliverOutcome } from "./handoff.ts";
import { hostedOutcomeReceiver, outcomeDeskRecordUrl } from "./installation.ts";
import { digest, type DeliveryEnvelope } from "./receiver.ts";

const hostedAgents = "https://signudoc-agents-sandbox.vercel.app";
const hostedDesk = "https://signudoc-events-desk-sandbox.vercel.app";

test("only the maintained Vercel installations use the dedicated hosted receiver", () => {
  for (const origin of [hostedAgents, hostedDesk]) {
    const env = { APP_URL: origin, VERCEL: "1" };
    assert.equal(hostedOutcomeReceiver(env), hostedDesk);
    assert.equal(
      outcomeDeskRecordUrl("example", env),
      hostedDesk + "/workspace/receiving-desk?request=example",
    );
    assert.equal(
      hostedOutcomeReceiver({ ...env, SIGNUDOC_LOCAL_INSTALL: "1" }),
      undefined,
    );
  }

  const fork = { APP_URL: "https://example.test", VERCEL: "1" };
  assert.equal(hostedOutcomeReceiver(fork), undefined);
  assert.equal(
    outcomeDeskRecordUrl("example", fork),
    fork.APP_URL + "/workspace/receiving-desk?request=example",
  );
  assert.equal(hostedOutcomeReceiver({ APP_URL: hostedAgents }), undefined);
});

test("a local delivery resolves its exact receipt without an HTTP dispatch", async (t) => {
  const origin = "http://127.0.0.1:3002";
  const prior = process.env.APP_URL;
  process.env.APP_URL = origin;
  t.after(() => {
    if (prior === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prior;
  });
  const receiver = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("A local delivery must stay inside this installation.");
  });
  const id = randomUUID();
  const envelope = {
    permissionId: randomUUID(),
    approval: { approvalId: randomUUID(), revision: 1 },
    receipt: { objectId: "fictional-object" },
    deliverable: {
      evidenceRevision: "b".repeat(64),
      goal: "Book a test venue",
      action: "booking_request",
      selectedOption: "Test venue",
      draft: "Fictional venue request",
    },
  } as DeliveryEnvelope;
  const query = t.mock.fn(async (statement: string, values: unknown[]) => {
    assert.match(statement, /from agent_receiving_requests where approval_id/);
    assert.deepEqual(values, [envelope.approval.approvalId]);
    return {
      rowCount: 1,
      rows: [
        {
          id,
          ordinal: 1,
          binding_digest: digest(envelope),
          action: envelope.deliverable.action,
        },
      ],
    };
  });
  const context = { database: { query } as unknown as DbPool } as TenantContext;
  assert.deepEqual(await deliverOutcome(context, envelope), {
    id,
    number: "BOOK-00001",
    recordUrl: origin + "/workspace/receiving-desk?request=" + id,
    action: "booking_request",
  });
  assert.equal(query.mock.callCount(), 1);
  assert.equal(receiver.mock.callCount(), 0);
});
