import assert from "node:assert/strict";
import test from "node:test";
import type { JobEvent, JobRoom } from "./protocol.ts";
import { acceptedJobHistory } from "./accepted-history.ts";

function event(
  version: number,
  kind: JobEvent["kind"],
  actor: JobEvent["actor"],
  body: JobEvent["body"] = {},
): JobEvent {
  return {
    requestId: `event-${version}`,
    kind,
    actor,
    body,
    version,
    createdAt: 1000 + version,
    sellerProof: null,
  };
}
const original = event(6, "deliver", "seller", {
  filename: "comparison.txt",
  sha256: "a".repeat(64),
  size: 15,
});
const revised = event(8, "deliver", "seller", {
  filename: "comparison.txt",
  sha256: "b".repeat(64),
  size: 30,
});
const acceptance = event(9, "accept_delivery", "buyer", {
  deliveryId: revised.requestId,
  sha256: revised.body.sha256,
  workspaceName: "Original workspace name",
});
const room: JobRoom = {
  jobId: "private-job",
  role: "buyer",
  status: "accepted",
  createdAt: 1000,
  version: 9,
  workspaceName: "Buyer team",
  latestQuoteId: "event-4",
  latestDeliveryId: revised.requestId,
  sellerConnected: true,
  workflowReviewRevoked: false,
  recommendedQuote: null,
  brief: {
    title: "Compare offers",
    requesterName: "Buyer team",
    sellerName: "Review desk",
    sellerEmail: "desk@example.invalid",
    request: "Compare both quotes",
    deliverable: "Comparison",
    criteria: ["Include freight"],
    pricing: "unpaid",
    deadline: "2026-12-03",
  },
  events: [
    event(1, "open", "seller"),
    event(2, "ask", "seller", { text: "Include freight?" }),
    event(3, "answer", "buyer", { text: "Yes.", questionId: "event-2" }),
    event(4, "quote", "seller", {
      amountMinor: 0,
      currency: "AUD",
      terms: "An unpaid review of both offers.",
    }),
    event(5, "accept_quote", "policy", { quoteId: "event-4" }),
    original,
    event(7, "request_correction", "buyer", {
      deliveryId: original.requestId,
      text: "Include the delivery cutoff.",
    }),
    revised,
    acceptance,
  ],
  receipt: {
    protocol: "signudoc.private-job.receipt.v1",
    jobId: "private-job",
    title: "Compare offers",
    quote: {
      requestId: "event-4",
      approvalId: "event-5",
      amountMinor: 0,
      currency: "AUD",
      terms: "An unpaid review of both offers.",
      approvedBy: "policy",
    },
    delivery: {
      requestId: revised.requestId,
      filename: "comparison.txt",
      size: 30,
      sha256: String(revised.body.sha256),
    },
    acceptance: {
      requestId: acceptance.requestId,
      acceptedAt: acceptance.createdAt,
      workspaceName: "Original workspace name",
      organizationId: "org",
      ownerWalletId: "wallet",
    },
  },
};

test("one ordered timeline uses the actual creation, participants, quote and linked conversation", () => {
  const rows = acceptedJobHistory(room);
  assert.deepEqual(
    rows.map((r) => r.id),
    ["request", ...room.events.map((e) => e.requestId)],
  );
  assert.equal(rows[0].at, 1000);
  assert.equal(rows[1].actor, "Review desk");
  assert.deepEqual(
    [rows[3].detail, rows[3].replyTo],
    ["Yes.", "Include freight?"],
  );
  assert.deepEqual(
    [rows[4].title, rows[4].detailLabel],
    ["Unpaid review proposed", "Quote terms"],
  );
  assert.equal(rows[5].actor, "Workspace approval rule");
  assert.equal(rows[7].detail, "Include the delivery cutoff.");
  assert.equal(rows[8].title, "Revised file submitted · Version 2");
  assert.deepEqual(
    rows.filter((r) => r.acceptedFile).map((r) => r.id),
    ["event-8", "event-9"],
  );
  assert.equal(rows[9].actor, "Original workspace name");
  assert.deepEqual(acceptedJobHistory({ ...room, role: "seller" }), rows);
});

test("older payloads can omit request time and an unbound receipt cannot mark or expose a delivery", () => {
  const rows = acceptedJobHistory({
    ...room,
    createdAt: undefined,
    receipt: null,
  });
  assert.equal(rows[0].at, null);
  assert.equal(
    rows.some((r) => r.acceptedFile || r.delivery),
    false,
  );
  assert.equal(rows[8].detail, "comparison.txt");
});

test("only actual job transitions appear for quote-free jobs and reads never become milestones", () => {
  const rows = acceptedJobHistory({
    ...room,
    events: [
      room.events[0],
      event(2, "read_file", "seller"),
      revised,
      acceptance,
    ],
  });
  assert.deepEqual(
    rows.map((r) => r.title),
    ["Job requested", "Reviewer joined", "File submitted", "Delivery accepted"],
  );
  const paid = acceptedJobHistory({
    ...room,
    events: [
      event(1, "quote", "seller", {
        amountMinor: 15000,
        currency: "AUD",
        terms: "Report fee.",
      }),
    ],
  });
  assert.match(paid[1].title, /AUD 150\.00/);
});
