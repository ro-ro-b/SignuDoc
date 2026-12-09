import assert from "node:assert/strict";
import test from "node:test";
import { validateWorkflowDeclaration } from "../agent-workflows/definition.ts";
import type { JobEvent, JobRoom } from "./protocol.ts";
import {
  acceptedDelivery,
  deliveryCorrection,
  deliveryHandoff,
  deliveryKey,
  jobRoomSections,
  receiptForDelivery,
  roomNextStep,
  workflowDeliveryOutputs,
} from "./review.ts";

const at = "2026-12-01T05:00:00.000Z";
const invitation = "https://example.invalid/job#invite=private-test-secret";
const initial: JobRoom = {
  jobId: "room-1",
  workspaceName: "Fictional workspace",
  brief: {
    title: "Review kitchen inspection",
    request: "Inspect the fixture",
    deliverable: "A finding and explanation",
    criteria: ["Identify the defect", "Explain the action"],
    deadline: "2026-12-03",
    requesterName: "Test buyer",
    sellerName: "Test seller",
    sellerEmail: "private-seller@example.invalid",
    pricing: "unpaid",
  },
  recommendedQuote: null,
  receipt: null,
  role: "buyer",
  status: "requested",
  version: 0,
  latestQuoteId: null,
  latestDeliveryId: null,
  sellerConnected: false,
  workflowReviewRevoked: false,
  invitationUrl: invitation,
  events: [],
};

function event(
  requestId: string,
  version: number,
  actor: JobEvent["actor"],
  kind: JobEvent["kind"],
  body: JobEvent["body"],
): JobEvent {
  return {
    version,
    requestId,
    actor,
    kind,
    body,
    createdAt: Date.parse(at),
    sellerProof: null,
  };
}

const original = event("delivery-1", 4, "seller", "deliver", {
  filename: "review-v1.json",
  sha256: "a".repeat(64),
  size: 100,
});
const correction = event("correction-1", 5, "buyer", "request_correction", {
  deliveryId: original.requestId,
  sha256: original.body.sha256,
  text: "Explain the action.",
});
const workflow = validateWorkflowDeclaration({
  definition: {
    version: 1,
    id: "inspection-review",
    revision: 2,
    title: "Inspect a fixture",
    inputs: [{ name: "asset", type: "string" }],
    outputs: [
      { name: "has_defect", type: "boolean" },
      { name: "cost", type: "number" },
    ],
    assertions: [],
  },
  inputs: { asset: "fictional fixture" },
});
const revised = event("delivery-2", 6, "seller", "deliver", {
  filename: "review-v2.json",
  sha256: "b".repeat(64),
  size: 125,
  workflowSha256: "c".repeat(64),
  workflowOutput: JSON.stringify({ has_defect: false, cost: 0 }),
});
const corrected: JobRoom = {
  ...initial,
  brief: { ...initial.brief, workflow },
  sellerConnected: true,
  status: "delivered",
  latestDeliveryId: revised.requestId,
  events: [original, correction, revised],
  version: revised.version,
};

test("next steps follow job role, connection, workflow, correction and closure", () => {
  assert.equal(roomNextStep(initial).target, jobRoomSections.invitation);
  assert.equal(
    roomNextStep({ ...initial, sellerConnected: true }).title,
    "Waiting for a quote",
  );
  assert.equal(
    roomNextStep({ ...initial, role: "seller", sellerConnected: true }).target,
    jobRoomSections.submit,
  );
  assert.equal(
    roomNextStep({ ...initial, sellerConnected: true, status: "quoted" })
      .target,
    jobRoomSections.quote,
  );
  assert.equal(
    roomNextStep({ ...initial, sellerConnected: true, status: "working" })
      .title,
    "Waiting for delivery",
  );
  assert.equal(
    roomNextStep({ ...corrected, status: "requested" }).title,
    "Waiting for delivery",
  );
  assert.equal(roomNextStep(corrected).title, "The delivery needs your review");
  assert.equal(
    roomNextStep({ ...corrected, role: "seller" }).title,
    "Waiting for the owner’s decision",
  );
  assert.equal(
    roomNextStep({
      ...corrected,
      role: "seller",
      status: "correction_requested",
    }).target,
    jobRoomSections.submit,
  );
  assert.equal(
    roomNextStep({ ...corrected, status: "accepted" }).target,
    jobRoomSections.proof,
  );
  assert.equal(
    roomNextStep({ ...corrected, status: "accepted", role: "seller" }).target,
    jobRoomSections.delivery,
  );
  assert.equal(
    roomNextStep({ ...corrected, workflowReviewRevoked: true }).target,
    jobRoomSections.activity,
  );
});

test("delivery review keys and decisions bind to the exact file", () => {
  const changed = {
    ...revised,
    body: { ...revised.body, sha256: original.body.sha256 },
  };
  assert.notEqual(deliveryKey(revised), deliveryKey(original));
  assert.notEqual(deliveryKey(revised), deliveryKey(changed));
  assert.equal(
    deliveryCorrection(corrected, original)?.requestId,
    correction.requestId,
  );
  assert.equal(deliveryCorrection(corrected, revised), undefined);
  assert.equal(
    deliveryCorrection(corrected, {
      ...original,
      body: { ...original.body, sha256: revised.body.sha256 },
    }),
    undefined,
  );
  assert.deepEqual(workflowDeliveryOutputs(revised), [
    ["has_defect", false],
    ["cost", 0],
  ]);
  assert.equal(
    workflowDeliveryOutputs({
      ...revised,
      body: { workflowOutput: "broken JSON" },
    }),
    null,
  );
  assert.equal(
    workflowDeliveryOutputs({
      ...revised,
      body: { workflowOutput: '{"bad":{}}' },
    }),
    null,
  );
});

test("private handoff separates room evidence, browser checks and independent verification", () => {
  const args = {
    room: corrected,
    network: "sandbox" as const,
    reviewedDelivery: deliveryKey(revised),
    checkedCriteria: [1, 1, 10],
    fileVerified: true,
    selectedFileMatched: false,
    exportedAt: at,
  };
  const summary = deliveryHandoff(args);
  assert.deepEqual(summary.thisBrowserSession, {
    downloadedFileSha256Matched: true,
    selectedFileSha256Matched: false,
    criteriaMarkedReviewed: [{ item: 2, criterion: "Explain the action" }],
  });
  assert.equal(summary.recordedBySignuDoc.acceptance, null);
  assert.equal(summary.recordedBySignuDoc.delivery.sha256, revised.body.sha256);
  assert.deepEqual(summary.recordedBySignuDoc.corrections, [
    {
      requestId: correction.requestId,
      deliveryId: original.requestId,
      deliverySha256: original.body.sha256,
      requestedAt: at,
      changes: correction.body.text,
    },
  ]);
  assert.deepEqual(summary.recordedBySignuDoc.workflow?.submittedOutputs, [
    { field: "has_defect", value: false },
    { field: "cost", value: 0 },
  ]);
  assert.match(
    summary.independentVerification.dualProof,
    /separate Dual acceptance proof/,
  );
  assert.equal(
    deliveryHandoff({ ...args, fileVerified: false }).thisBrowserSession
      .downloadedFileSha256Matched,
    null,
  );
  assert.throws(
    () => deliveryHandoff({ ...args, reviewedDelivery: deliveryKey(original) }),
    /Open the current delivery/,
  );
  assert.throws(
    () => deliveryHandoff({ ...args, room: { ...corrected, role: "seller" } }),
    /Open the current delivery/,
  );
  const exported = JSON.stringify(summary);
  assert.equal(exported.includes(invitation), false);
  assert.equal(exported.includes(initial.brief.sellerEmail), false);
});

test("a receipt is attached only when the recorded acceptance names the exact delivered file", () => {
  const accepted: JobRoom = {
    ...corrected,
    status: "accepted",
    receipt: {
      protocol: "signudoc.private-job.workflow-receipt.v1",
      jobId: corrected.jobId,
      title: corrected.brief.title,
      workflow,
      delivery: {
        requestId: revised.requestId,
        filename: String(revised.body.filename),
        sha256: String(revised.body.sha256),
        size: Number(revised.body.size),
        workflowSha256: String(revised.body.workflowSha256),
        outputs: { has_defect: false, cost: 0 },
      },
      acceptance: {
        requestId: "accept-1",
        acceptedAt: Date.parse(at),
        organizationId: "org-fictional",
        ownerWalletId: "wallet-fictional",
        workspaceName: initial.workspaceName,
      },
    },
  };
  assert.equal(receiptForDelivery(accepted, original), null);
  assert.equal(acceptedDelivery(accepted), revised);
  assert.equal(acceptedDelivery({ ...accepted, role: "seller" }), revised);
  assert.equal(
    acceptedDelivery({ ...accepted, latestDeliveryId: original.requestId }),
    revised,
  );
  assert.equal(acceptedDelivery({ ...accepted, jobId: "other" }), undefined);
  assert.equal(
    acceptedDelivery({ ...accepted, status: "delivered" }),
    undefined,
  );
  assert.equal(
    acceptedDelivery({
      ...accepted,
      events: [
        original,
        { ...revised, body: { ...revised.body, sha256: "a".repeat(64) } },
      ],
    }),
    undefined,
  );
  assert.equal(
    receiptForDelivery(accepted, revised)?.acceptance.requestId,
    "accept-1",
  );
  assert.deepEqual(
    deliveryHandoff({
      room: accepted,
      network: "sandbox",
      reviewedDelivery: deliveryKey(revised),
      checkedCriteria: [],
      fileVerified: false,
      selectedFileMatched: null,
      exportedAt: at,
    }).recordedBySignuDoc.acceptance,
    {
      requestId: "accept-1",
      acceptedAt: at,
      organizationId: "org-fictional",
      ownerWalletId: "wallet-fictional",
    },
  );
});
