import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import type { TenantAgreementView } from "../../dual-tenant/view.ts";
import {
  privateJobProtocol,
  type JobEvent,
  type JobRoom,
  type SellerRequest,
} from "../../private-agent-room/protocol.ts";
import type { AgentJob } from "../../private-agent-room/work-queue.ts";
import { canonicalJson } from "../../utils/canonical-json.ts";
import { agreementReview, jobDecision, jobQueue } from "./actions.ts";

const id = "9e49957c-628d-4d24-8079-9a622d4f0749";
const eventId = "253592ab-ec22-4301-8332-a20db2092148";
const digest = "c".repeat(64);
const now = Date.parse("2026-12-03T10:30:00.000Z");

const agreement: TenantAgreementView = {
  envelope: {
    completedAt: null,
    createdAt: now,
    expired: false,
    expiresAt: null,
    filename: "agreement.pdf",
    id,
    pageCount: 1,
    recordVersion: 2,
    routing: "ordered",
    sentAt: null,
    sizeBytes: 1024,
    status: "draft",
    title: "Untrusted title",
  },
  guests: [
    {
      name: "Second signer",
      email: "second@example.test",
      position: 2,
      signedAt: null,
      status: "pending",
      hasSignatureField: false,
    },
    {
      name: "First signer",
      email: "first@example.test",
      position: 1,
      signedAt: null,
      status: "pending",
    },
  ],
  next: { detail: "Review the draft.", step: "record" },
  approval: null,
  record: null,
  withdrawal: null,
  correction: null,
};

test("agreement cards keep signing order and ask for a fresh draft review", () => {
  const result = agreementReview(agreement);
  assert.deepEqual(
    result.facts.map((fact) => fact.label),
    ["Signing order", "1. First signer", "2. Second signer"],
  );
  assert.match(result.facts[2].value, /Signature field missing/);
  assert.deepEqual(
    result.prompts.map((prompt) => prompt.label),
    ["Review before sending", "Refresh signing status"],
  );
  assert.match(result.prompts[0].text, new RegExp(id));
  assert.match(result.prompts[0].text, /separate confirmation/);
  assert.doesNotMatch(result.prompts[0].text, /Untrusted title|@example\.test/);
});

test("agreement cards identify group routing and use refresh-only on terminal or unsettled drafts", () => {
  const grouped = agreementReview({
    ...agreement,
    envelope: { ...agreement.envelope, routing: "mixed:1,1" },
  });
  assert.deepEqual(
    grouped.facts.map((fact) => fact.label),
    ["Signing order", "Group 1 · First signer", "Group 1 · Second signer"],
  );
  for (const view of [
    {
      ...agreement,
      envelope: { ...agreement.envelope, status: "sent" as const },
    },
    { ...agreement, envelope: { ...agreement.envelope, expired: true } },
    { ...agreement, next: { detail: "Still settling", step: "check" } },
    {
      ...agreement,
      approval: { state: "rejected" as const, objectId: null, actionId: null },
    },
  ]) {
    assert.deepEqual(
      agreementReview(view).prompts.map((prompt) => prompt.label),
      ["Refresh signing status"],
    );
  }
});

test("the queue prioritizes open decisions by deadline and keeps titles out of prompts", () => {
  const job = (
    n: number,
    status: AgentJob["status"],
    extra: Partial<AgentJob> = {},
  ): AgentJob => ({
    jobId: `10000000-0000-4000-8000-00000000000${n}`,
    title: `Untrusted title ${n}`,
    status,
    reviewStopped: false,
    updatedAt: now,
    ...extra,
  });
  const queue = jobQueue(
    [
      job(1, "requested", { deadline: "2026-12-01" }),
      job(2, "accepted"),
      job(3, "delivered", { deadline: "2026-12-06", review: true }),
      job(4, "quoted", { deadline: "2026-12-03" }),
      job(5, "delivered", { reviewStopped: true }),
      job(6, "working", { openQuestions: 1, deadline: "2026-12-04" }),
    ],
    now,
  );
  assert.deepEqual(
    queue.facts.map((fact) => fact.value.split(" · ")[0]),
    [
      "Quote to review",
      "Question to answer",
      "Findings to review",
      "Awaiting quote",
    ],
  );
  assert.match(queue.notice, /3 need your action · 1 waiting · 1 past due/);
  assert.deepEqual(
    queue.prompts.map((prompt) => prompt.label),
    ["Review job 1", "Review job 2", "Review job 3"],
  );
  assert.match(queue.prompts[0].text, /10000000-0000-4000-8000-000000000004/);
  assert.doesNotMatch(queue.prompts[0].text, /Untrusted title/);
});

const room: JobRoom = {
  jobId: id,
  workspaceName: "QA workspace",
  brief: {
    requesterName: "Buyer",
    sellerName: "Seller",
    sellerEmail: "seller@example.test",
    title: "Untrusted title",
    request: "Provide a proposal",
    deliverable: "A PDF",
    criteria: ["Include a delivery date"],
    deadline: "2026-12-17",
    pricing: "paid",
  },
  role: "buyer",
  status: "working",
  version: 3,
  latestQuoteId: null,
  latestDeliveryId: null,
  receipt: null,
  recommendedQuote: null,
  sellerConnected: true,
  workflowReviewRevoked: false,
  events: [],
};

test("quote review requires an exact signed current quote and separate authority", () => {
  const keys = generateKeyPairSync("ed25519");
  const unsigned: Omit<SellerRequest, "signature"> = {
    jobId: id,
    protocol: privateJobProtocol,
    operation: "quote",
    requestId: eventId,
    expectedVersion: 1,
    issuedAt: now,
    publicKey: keys.publicKey
      .export({ type: "spki", format: "pem" })
      .toString(),
    body: {
      amountMinor: 62500,
      currency: "AUD",
      terms: "Untrusted quote terms",
    },
  };
  const quote: JobEvent = {
    version: 2,
    actor: "seller",
    kind: "quote",
    requestId: eventId,
    body: {
      amountMinor: 62500,
      currency: "AUD",
      terms: "Untrusted quote terms",
    },
    createdAt: now,
    sellerProof: {
      expectedVersion: unsigned.expectedVersion,
      issuedAt: unsigned.issuedAt,
      publicKey: unsigned.publicKey,
      signature: sign(
        null,
        Buffer.from(canonicalJson(unsigned)),
        keys.privateKey,
      ).toString("base64"),
    },
  };
  const quoted: JobRoom = {
    ...room,
    status: "quoted",
    latestQuoteId: eventId,
    events: [quote],
  };
  const result = jobDecision(quoted, null);
  assert.match(result.facts[0].value, /AUD\s+625\.00/);
  assert.match(result.prompts[0].text, new RegExp(eventId));
  assert.match(result.prompts[0].text, /room version 3/);
  assert.match(
    result.prompts[0].text,
    /before accepting or authorizing any work/,
  );
  assert.doesNotMatch(result.prompts[0].text, /Untrusted/);
  const changed = jobDecision(
    {
      ...quoted,
      events: [{ ...quote, body: { ...quote.body, amountMinor: 62700 } }],
    },
    null,
  );
  assert.match(changed.notice ?? "", /could not be confirmed/);
  assert.deepEqual(
    changed.prompts.map((prompt) => prompt.label),
    ["Refresh job"],
  );
});

test("delivery decision prompts require a verified file for the current room version", () => {
  const delivered: JobRoom = {
    ...room,
    status: "delivered",
    latestDeliveryId: eventId,
    events: [
      {
        requestId: eventId,
        actor: "seller",
        kind: "deliver",
        createdAt: now,
        version: 3,
        body: { filename: "Untrusted filename.pdf", sha256: digest, size: 512 },
        sellerProof: null,
      },
    ],
  };
  const evidence = {
    jobId: id,
    deliveryId: eventId,
    filename: "Untrusted filename.pdf",
    size: 512,
    sha256: digest,
    roomVersion: 3,
    eventVersion: 3,
    sellerSignature: "verified" as const,
    workflowChecks: null,
  };
  const result = jobDecision(delivered, evidence);
  assert.match(result.facts[1].value, /seller signature verified/);
  assert.deepEqual(
    result.prompts.map((prompt) => prompt.label),
    ["Review for acceptance", "Prepare a correction request", "Refresh job"],
  );
  for (const prompt of result.prompts.slice(0, 2)) {
    assert.match(prompt.text, new RegExp(eventId));
    assert.match(prompt.text, new RegExp(digest));
    assert.match(prompt.text, /room version 3/);
    assert.match(prompt.text, /confirm/);
    assert.doesNotMatch(prompt.text, /Untrusted/);
  }
  for (const stale of [
    null,
    { ...evidence, roomVersion: 2 },
    { ...evidence, sha256: "b".repeat(64) },
  ]) {
    assert.deepEqual(
      jobDecision(delivered, stale).prompts.map((prompt) => prompt.label),
      ["Refresh job"],
    );
  }
  assert.deepEqual(
    jobDecision(
      { ...delivered, workflowReviewRevoked: true },
      evidence,
    ).prompts.map((prompt) => prompt.label),
    ["Refresh job"],
  );
});
