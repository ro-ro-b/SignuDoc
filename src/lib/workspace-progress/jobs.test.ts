import assert from "node:assert/strict";
import { test } from "node:test";
import type { PrivateJobProgress } from "../private-agent-room/store.ts";
import { projectJobProgress } from "./jobs.ts";

const acceptedJob = {
  jobId: "8ad06c36-67a9-4a84-a29a-ab3d5f2c3f17",
  title: "Contract review",
  status: "accepted",
  workflow: true,
  reviewerConnected: true,
  reviewRevoked: false,
  quoteId: null,
  deliveryId: "e1b386d5-2991-4470-a90d-8c81a964aa91",
  deliverySha256: "a".repeat(64),
  workflowSha256: "b".repeat(64),
  acceptanceId: "33f54752-da7c-49d5-8834-3ab7fe1f7c4e",
  receiptStarted: false,
  receiptObjectId: null,
  receiptActionId: null,
  receiptFingerprint: null,
  signedWorkflow: null,
  events: [],
} satisfies PrivateJobProgress;

const confirmedReceipt = {
  receiptStarted: true,
  receiptObjectId: "c".repeat(24),
  receiptActionId: "d".repeat(24),
};

test("accepted jobs distinguish private, available, pending and published receipts", () => {
  const quoteJob = projectJobProgress({
    ...acceptedJob,
    workflow: false,
    quoteId: "656f172d-87a8-4048-bb22-2d4ebad1e2d4",
    workflowSha256: null,
  });
  assert.equal(quoteJob.dualReceipt, "private");
  assert.equal(projectJobProgress(acceptedJob).dualReceipt, "available");
  assert.equal(
    projectJobProgress({ ...acceptedJob, receiptStarted: true }).dualReceipt,
    "pending",
  );
  assert.equal(
    projectJobProgress({ ...acceptedJob, ...confirmedReceipt }).dualReceipt,
    "published",
  );
});

test("missing acceptance and earlier jobs keep receipt status and refs absent", () => {
  const legacyJob = projectJobProgress({
    ...acceptedJob,
    ...confirmedReceipt,
    acceptanceId: null,
  });
  const deliveredJob = projectJobProgress({
    ...acceptedJob,
    ...confirmedReceipt,
    status: "delivered",
  });
  assert.equal(legacyJob.next?.label, "Check the private acceptance");
  for (const job of [legacyJob, deliveredJob]) {
    assert(!Object.hasOwn(job, "dualReceipt"));
    assert(
      !job.refs.some((ref) => ref.kind === "object" || ref.kind === "action"),
    );
    assert(!job.steps.some((step) => step.id === "receipt"));
  }
});

test("a journal with a missing or malformed receipt reference remains pending", () => {
  for (const refs of [
    { receiptObjectId: null },
    { receiptActionId: "invalid" },
  ]) {
    const job = projectJobProgress({
      ...acceptedJob,
      ...confirmedReceipt,
      ...refs,
    });
    assert.equal(job.dualReceipt, "pending");
    assert(
      !job.refs.some((ref) => ref.kind === "object" || ref.kind === "action"),
    );
    assert(!job.steps.some((step) => step.id === "receipt"));
  }
});
