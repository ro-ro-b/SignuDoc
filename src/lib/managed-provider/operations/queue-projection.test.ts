import assert from "node:assert/strict";
import { test } from "node:test";

import type { TenantWrite } from "../../dual-tenant/store.ts";
import type { ProgressRecord } from "../../workspace-progress/types.ts";
import { jobItem } from "./agent-jobs.ts";
import { agreementDualWrite, agreementItem } from "./agreements.ts";
import { bookingItem } from "./bookings.ts";
import {
  classifyIssuance,
  documentItem,
  type IssuanceJournalState,
} from "./documents.ts";
import { compareItems, maskedReference } from "./queue.ts";

const client = { workspaceId: "client-a", name: "Fictional Aster Pty Ltd" };
const NOW = Date.UTC(2026, 10, 30, 9);
const DAY = 24 * 60 * 60 * 1000;

function write(partial: Partial<TenantWrite>): TenantWrite {
  return {
    attempt: 1,
    confirmedAt: null,
    credential: "session",
    dataHash: null,
    dispatch: "none",
    dispatchedAt: null,
    envelopeId: "env-1",
    facts: null,
    httpStatus: null,
    lastProblem: null,
    nonce: null,
    objectId: null,
    requestSha256: "0".repeat(64),
    resultId: null,
    settled: null,
    snapshot: null,
    step: "issued",
    ...partial,
  } as TenantWrite;
}

test("agreement writes: uncertain outranks failed, which outranks pending", () => {
  assert.equal(agreementDualWrite([]), null);
  assert.equal(
    agreementDualWrite([
      write({ dispatch: "accepted", settled: "confirmed", resultId: "a1" }),
    ]),
    null,
  );
  assert.equal(
    agreementDualWrite([write({ dispatch: "accepted" })])?.state,
    "pending",
  );
  assert.equal(
    agreementDualWrite([
      write({ dispatch: "rejected", settled: "not_applied" }),
    ])?.state,
    "failed",
  );
  assert.equal(
    agreementDualWrite([
      write({ dispatch: "rejected", settled: "not_applied" }),
      write({ step: "completed", dispatch: "uncertain" }),
    ])?.state,
    "uncertain",
  );
  // A later confirmed attempt settles a stage whose first attempt failed.
  assert.equal(
    agreementDualWrite([
      write({ attempt: 1, dispatch: "rejected", settled: "not_applied" }),
      write({
        attempt: 2,
        dispatch: "accepted",
        settled: "confirmed",
        resultId: "a2",
      }),
    ]),
    null,
  );
});

function record(partial: Partial<ProgressRecord>): ProgressRecord {
  return {
    id: "6f1d3b8e-1111-4222-8333-944455556666",
    kind: "agreement",
    title: "Confidential supply agreement for Jane Citizen",
    stage: "Out for signature",
    next: { who: "others", label: "Waiting for invited guests to sign" },
    href: "/workspace/agreements/6f1d3b8e-1111-4222-8333-944455556666",
    refs: [
      { kind: "hash", label: "Sealed PDF SHA-256", value: "f".repeat(64) },
      { kind: "object", label: "Agreement object", value: "1".repeat(24) },
      { kind: "action", label: "Agreement action", value: "2".repeat(24) },
      { kind: "id", label: "Agreement reference", value: "SDT-ABCDEFGHJKMN" },
    ],
    steps: [],
    agreementHashes: ["f".repeat(64)],
    ...partial,
  };
}

test("agreements on track are not queued; deadlines and owner turns are", () => {
  const candidate = {
    id: "6f1d3b8e-1111-4222-8333-944455556666",
    status: "sent",
    expiresAt: Math.floor((NOW + 10 * DAY) / 1000),
    createdAt: Math.floor((NOW - 5 * DAY) / 1000),
  };
  assert.equal(agreementItem(client, candidate, record({}), [], NOW), null);
  const soon = agreementItem(
    client,
    { ...candidate, expiresAt: Math.floor((NOW + DAY) / 1000) },
    record({}),
    [],
    NOW,
  );
  assert.equal(soon?.urgency, "watch");
  assert.equal(soon?.next?.party, "client_participants");
  assert.equal(soon?.deadline?.label, "Signing deadline");
  const overdue = agreementItem(
    client,
    { ...candidate, expiresAt: Math.floor((NOW - DAY) / 1000) },
    record({}),
    [],
    NOW,
  );
  assert.equal(overdue?.urgency, "attention");
  const owner = agreementItem(
    client,
    candidate,
    record({
      next: { who: "workspace", label: "Send invitations" },
      stage: "Ready to send",
    }),
    [],
    NOW,
  );
  assert.equal(owner?.urgency, "action");
  assert.equal(owner?.next?.party, "client_owner");
  // Only native Dual identifiers are kept; title, hashes and references are not.
  const text = JSON.stringify(owner);
  assert.equal(text.includes("Confidential"), false);
  assert.equal(text.includes("f".repeat(64)), false);
  assert.equal(text.includes("SDT-ABCDEFGHJKMN"), false);
  assert.deepEqual(
    owner?.evidence.map(({ kind }) => kind),
    ["object", "action"],
  );
  const uncertain = agreementItem(
    client,
    candidate,
    record({ next: { who: "system", label: "Confirm the agreement on Dual" } }),
    [write({ dispatch: "uncertain" })],
    NOW,
  );
  assert.equal(uncertain?.urgency, "attention");
  assert.equal(uncertain?.dualWrite?.state, "uncertain");
  assert.match(uncertain?.safeStep ?? "", /never resent or reissued/);
});

test("an expired agreement without a closure step needs owner review", () => {
  const candidate = {
    id: record({}).id,
    status: "sent",
    expiresAt: Math.floor((NOW - DAY) / 1000),
    createdAt: Math.floor((NOW - 2 * DAY) / 1000),
  };
  const expired = agreementItem(
    client,
    candidate,
    record({ stage: "Expired", next: null }),
    [],
    NOW,
  );
  assert.equal(expired?.urgency, "attention");
  assert.deepEqual(expired?.next, {
    party: "client_owner",
    label: "Review the expired agreement",
  });
  assert.equal(expired?.deadline?.at, candidate.expiresAt * 1000);
  assert.equal(expired?.dualWrite, null);
  assert.equal(expired?.safeStep, null);
  assert.equal(
    agreementItem(
      client,
      candidate,
      record({ stage: "Closed", next: null }),
      [],
      NOW,
    ),
    null,
  );
});

test("failed and uncertain agreement writes need owner review before guests act", () => {
  const candidate = {
    id: record({}).id,
    status: "sent",
    expiresAt: Math.floor((NOW + 10 * DAY) / 1000),
    createdAt: Math.floor((NOW - DAY) / 1000),
  };
  const cases = [
    {
      journal: write({ dispatch: "rejected", settled: "not_applied" }),
      state: "failed",
      label: "Review why the Dual write was not applied",
      safeStep: /any retry runs through the item’s own checked flow/,
    },
    {
      journal: write({ dispatch: "uncertain" }),
      state: "uncertain",
      label: "Check the saved write on Dual",
      safeStep: /never resent or reissued blindly/,
    },
  ];
  for (const { journal, state, label, safeStep } of cases) {
    const item = agreementItem(client, candidate, record({}), [journal], NOW);
    assert.equal(item?.urgency, "attention");
    assert.equal(item?.dualWrite?.state, state);
    assert.deepEqual(item?.next, { party: "client_owner", label });
    assert.match(item?.safeStep ?? "", safeStep);
    const confirmed = write({
      attempt: 2,
      dispatch: "accepted",
      settled: "confirmed",
      resultId: "a2",
    });
    assert.equal(
      agreementItem(client, candidate, record({}), [journal, confirmed], NOW),
      null,
    );
  }
});

function journal(partial: Partial<IssuanceJournalState>): IssuanceJournalState {
  return {
    requestId: "9a1b2c3d-0000-4000-8000-000000000001",
    reference: "SDOC-0123456789ABCDEF1234",
    documentType: "certificate",
    templateDispatched: false,
    templateId: null,
    mintNonce: null,
    actionId: null,
    issued: false,
    objectId: null,
    createdAt: NOW - DAY,
    change: null,
    changeDeclined: false,
    total: 1,
    ...partial,
  };
}

test("issuance journal states map to none, uncertain, pending or failed", () => {
  const template = "3".repeat(24);
  const cases: Array<
    [Partial<IssuanceJournalState>, string | null, string | null]
  > = [
    [{}, "none", "action"],
    [{ templateDispatched: true }, "uncertain", "attention"],
    [{ templateDispatched: true, templateId: template }, "none", "action"],
    [
      { templateDispatched: true, templateId: template, mintNonce: 7 },
      "uncertain",
      "attention",
    ],
    [
      {
        templateDispatched: true,
        templateId: template,
        mintNonce: 7,
        actionId: "4".repeat(24),
      },
      "pending",
      "action",
    ],
    [
      { issued: true, templateId: template, actionId: "4".repeat(24) },
      null,
      null,
    ],
    [
      {
        issued: true,
        change: { action: "withdraw", nonce: 9, actionId: null },
      },
      "uncertain",
      "attention",
    ],
    [
      {
        issued: true,
        change: { action: "replace", nonce: null, actionId: null },
      },
      "none",
      "action",
    ],
    [{ issued: true, changeDeclined: true }, "failed", "attention"],
    [
      {
        issued: true,
        change: { action: "withdraw", nonce: 9, actionId: "5".repeat(24) },
      },
      null,
      null,
    ],
  ];
  for (const [partial, state, urgency] of cases) {
    const classified = classifyIssuance(journal(partial));
    assert.equal(
      classified?.dualWrite.state ?? null,
      state,
      JSON.stringify(partial),
    );
    assert.equal(classified?.urgency ?? null, urgency, JSON.stringify(partial));
  }
});

test("document items mask the reference and keep private fields out", () => {
  const item = documentItem(
    client,
    journal({
      templateDispatched: true,
      templateId: "3".repeat(24),
      mintNonce: 7,
    }),
  );
  assert.equal(item?.handle, "SDOC-…1234");
  assert.equal(maskedReference("WCD-0123456789ABCDEF9876"), "WCD-…9876");
  assert.equal(JSON.stringify(item).includes("0123456789ABCDEF"), false);
  assert.equal(item?.handoff?.path, "/workspace/issue");
  assert.equal(item?.label, "Issued document · Certificate");
  assert.match(item?.safeStep ?? "", /never resent or reissued/);
});

test("bookings surface review, dispatch and invoice gaps without private details", () => {
  const job = {
    approvalEnvelopeId: "7c0d1e2f-aaaa-4bbb-8ccc-ddddeeeeffff",
    date: "2026-11-30",
    dispatchedAt: null,
    invoiceRaisedAt: null,
    needsApprovalReview: false,
  };
  assert.equal(
    bookingItem(client, job, NOW)?.stage,
    "Dispatch not yet recorded",
  );
  assert.equal(bookingItem(client, { ...job, date: "2026-12-20" }, NOW), null);
  assert.equal(
    bookingItem(client, { ...job, date: "2026-11-28" }, NOW)?.urgency,
    "attention",
  );
  assert.equal(
    bookingItem(
      client,
      { ...job, date: "2026-11-28", dispatchedAt: NOW - 2 * DAY },
      NOW,
    )?.stage,
    "Visit done, invoice not raised",
  );
  assert.equal(
    bookingItem(
      client,
      {
        ...job,
        date: "2026-11-28",
        dispatchedAt: NOW - 2 * DAY,
        invoiceRaisedAt: NOW - DAY,
      },
      NOW,
    ),
    null,
  );
  const review = bookingItem(
    client,
    { ...job, date: "2027-01-10", needsApprovalReview: true },
    NOW,
  );
  assert.equal(review?.urgency, "attention");
  assert.equal(
    review?.handoff?.path,
    "/workspace/jobs/7c0d1e2f-aaaa-4bbb-8ccc-ddddeeeeffff",
  );
  assert.equal(review?.deadline?.dateOnly, true);
});

test("private jobs are queued only when the client owner is next", () => {
  const base = {
    jobId: "11111111-2222-4333-8444-555566667777",
    reviewerConnected: true,
    workflow: false,
    updatedAt: NOW - DAY,
    total: 1,
  };
  assert.equal(
    jobItem(client, { ...base, status: "quoted" })?.next?.label,
    "Review the current quote",
  );
  assert.equal(
    jobItem(client, { ...base, status: "delivered" })?.urgency,
    "action",
  );
  assert.equal(jobItem(client, { ...base, status: "working" }), null);
  assert.equal(
    jobItem(client, { ...base, status: "requested", reviewerConnected: false }),
    null,
  );
});

test("the queue sorts by urgency, then the nearest deadline", () => {
  const item = (
    key: string,
    urgency: "attention" | "action" | "watch",
    at: number | null,
  ) =>
    ({
      key,
      urgency,
      deadline: at === null ? null : { at, label: "", dateOnly: false },
      since: null,
    }) as Parameters<typeof compareItems>[0];
  const sorted = [
    item("c", "watch", NOW),
    item("b", "action", null),
    item("a2", "attention", NOW + DAY),
    item("a1", "attention", NOW),
  ].sort(compareItems);
  assert.deepEqual(
    sorted.map(({ key }) => key),
    ["a1", "a2", "b", "c"],
  );
});

test("a stalled automatic step needs attention; a settled outcome leaves the queue", () => {
  const candidate = {
    id: "6f1d3b8e-1111-4222-8333-944455556666",
    status: "completed",
    expiresAt: null,
    createdAt: Math.floor((NOW - 9 * DAY) / 1000),
  };
  const releasing = record({
    stage: "Signed, awaiting Dual",
    next: { who: "system", label: "Release the finished agreement" },
  });
  assert.equal(
    agreementItem(
      client,
      { ...candidate, updatedAt: Math.floor((NOW - 2 * 3600_000) / 1000) },
      releasing,
      [],
      NOW,
    ),
    null,
  );
  const stalled = agreementItem(
    client,
    { ...candidate, updatedAt: Math.floor((NOW - 2 * DAY) / 1000) },
    releasing,
    [],
    NOW,
  );
  assert.equal(stalled?.urgency, "attention");
  assert.equal(stalled?.next?.party, "signudoc");
  assert.match(stalled?.safeStep ?? "", /nothing is resent/);
  const declined = record({
    stage: "Approval declined",
    next: null,
    steps: [
      {
        id: "approval",
        title: "Approval",
        state: "attention",
        description: "",
        refs: [],
      },
    ],
  });
  assert.equal(
    agreementItem(client, { ...candidate, status: "draft" }, declined, [], NOW),
    null,
  );
});
