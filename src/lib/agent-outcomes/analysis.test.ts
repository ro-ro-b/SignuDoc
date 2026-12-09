import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  analyzeOutcome,
  OutcomeValidationError,
  parseOutcomeInput,
  planOutcomeGoal,
  type OutcomeInput,
} from "./analysis.ts";
import {
  publishingOutcomeExample,
  venueOutcomeExample,
  venueRevisedSource,
} from "./examples.ts";

function sha256(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

test("an editable goal seeds only the capacity and budget that its wording supports", () => {
  const goal = "Book a room for 120 people with a spending limit of AUD 2,200.";
  const seeded = planOutcomeGoal(goal);
  assert.equal(seeded.goal, goal);
  assert.equal(seeded.actionType, "booking_request");
  assert.equal(seeded.deliverable, "A booking request draft for review.");
  assert.deepEqual(seeded.spendingLimit, { amount: 2200, currency: "AUD" });
  assert.deepEqual(seeded.criteria, [
    {
      id: "capacity",
      label: "Capacity",
      operator: "at_least",
      target: "120",
      unit: "people",
      required: true,
    },
  ]);
  const initial = analyzeOutcome(seeded);
  assert.equal(initial.recommendation.status, "needs_evidence");
  assert.ok(initial.plan.steps.some((step) => step.includes(goal)));
  assert.equal(initial.draft.status, "held");
  assert.equal(
    planOutcomeGoal(
      "Purchase two microphones with a budget of AUD 120 per unit.",
    ).spendingLimit,
    undefined,
  );
  assert.equal(
    planOutcomeGoal("Prepare a maintenance ticket for the switchboard.")
      .actionType,
    "maintenance_ticket",
  );
  assert.equal(
    planOutcomeGoal("Choose a delivery date.").actionType,
    "custom_request",
  );
});

test("the 120 to 90 correction changes the recommendation and draft with exact source evidence", () => {
  const original = analyzeOutcome(venueOutcomeExample);
  assert.equal(original.recommendation.optionId, "harbour-loft");
  assert.deepEqual(
    original.options.map(({ requiredMet, preferencesMet }) => [
      requiredMet,
      preferencesMet,
    ]),
    [
      [true, 2],
      [true, 1],
      [true, 0],
    ],
  );
  assert.match(original.draft.text, /Booking request for Harbour Loft/);
  const nextInput = {
    ...venueOutcomeExample,
    sources: [venueRevisedSource, ...venueOutcomeExample.sources.slice(1)],
  };
  const updated = analyzeOutcome(nextInput, original);
  assert.notEqual(updated.revision, original.revision);
  assert.equal(updated.recommendation.optionId, "banksia-hall");
  assert.deepEqual(
    updated.options.map(({ requiredMet }) => requiredMet),
    [false, true, true],
  );
  assert.deepEqual(
    updated.options[0].checks.find(
      ({ criterionId }) => criterionId === "capacity",
    )?.evidence,
    [
      {
        sourceId: venueRevisedSource.id,
        sourceName: venueRevisedSource.name,
        sha256: sha256(venueRevisedSource.content),
        line: 2,
        excerpt: "The main hall seats 90 people.",
        value: "90 people",
        method: "passage",
      },
    ],
  );
  assert.deepEqual(updated.sourceChanges, [
    {
      kind: "revised",
      sourceId: venueRevisedSource.id,
      previous: original.sources[0],
      current: updated.sources[0],
    },
  ]);
  assert.match(
    updated.decisionChange?.reason ?? "",
    /Harbour Loft.*Capacity \(120 people → 90 people\).*Banksia Hall/,
  );
  assert.match(updated.draft.text, /Booking request for Banksia Hall/);
  assert.equal(updated.draft.status, "ready_for_review");
  assert.deepEqual(analyzeOutcome(nextInput, original), updated);
  assert.equal(analyzeOutcome(nextInput).revision, updated.revision);
});

test("a separate, still-active contradictory source blocks a competing option", () => {
  const input = {
    ...venueOutcomeExample,
    sources: [
      {
        ...venueRevisedSource,
        id: "separate-venue-update",
        name: "Capacity update",
      },
      ...venueOutcomeExample.sources,
    ],
  };
  const compared = analyzeOutcome(input);
  const capacity = compared.options[0].checks.find(
    ({ criterionId }) => criterionId === "capacity",
  );
  assert.equal(capacity?.status, "conflicting");
  assert.deepEqual(
    capacity?.evidence.map(({ value }) => value),
    ["90 people", "120 people"],
  );
  assert.equal(compared.recommendation.status, "needs_evidence");
  assert.equal(compared.draft.status, "held");
});

test("missing competitive evidence blocks a draft and unreadable currency is visible", () => {
  const missing = analyzeOutcome({
    ...venueOutcomeExample,
    sources: venueOutcomeExample.sources.slice(1),
  });
  assert.equal(missing.options[0].checks[0].status, "missing");
  assert.equal(missing.recommendation.status, "needs_evidence");
  assert.equal(missing.draft.status, "held");

  const input: OutcomeInput = {
    ...venueOutcomeExample,
    sources: venueOutcomeExample.sources.map((source) => ({
      ...source,
      content: source.content.replace(" AUD", " USD"),
    })),
  };
  const differentCurrency = analyzeOutcome(input);
  const cost = differentCurrency.options[0].checks.find(
    ({ criterionId }) => criterionId === "spending-limit",
  );
  assert.equal(cost?.status, "missing");
  assert.equal(cost?.evidence[0].excerpt, "Cost: 1,200 USD");
  assert.equal(differentCurrency.draft.status, "held");
});

test("publishing review uses distinct text and numeric criteria with a verbatim manual locator", () => {
  const analysis = analyzeOutcome(publishingOutcomeExample);
  assert.equal(analysis.plan.actionType, "publishing_review");
  assert.equal(analysis.recommendation.optionId, "editorial-portrait");
  assert.match(analysis.draft.text, /Publishing review for Editorial portrait/);
  const rights = analysis.options[0].checks[0];
  assert.equal(rights.status, "met");
  assert.equal(rights.evidence[0].method, "manual");
  assert.equal(rights.evidence[0].line, 2);
  assert.equal(
    rights.evidence[0].excerpt,
    "The rights desk records this review as cleared.",
  );
  assert.equal(analysis.options[1].checks[0].status, "unmet");
  const document = publishingOutcomeExample.sources[0];
  const outdated = analyzeOutcome(
    {
      ...publishingOutcomeExample,
      sources: [
        {
          ...document,
          content: document.content.replace("cleared.", "revoked."),
        },
        ...publishingOutcomeExample.sources.slice(1),
      ],
    },
    analysis,
  );
  assert.equal(outdated.options[0].checks[0].status, "missing");
  assert.equal(outdated.recommendation.status, "needs_evidence");
  assert.equal(outdated.sourceIssues[0].criterionId, "rights-status");
  assert.equal(outdated.draft.status, "held");
});

test("source IDs and hashes track renames, removal, added sources and exact text bytes", () => {
  const original = analyzeOutcome(publishingOutcomeExample);
  assert.equal(
    original.sources[0].sha256,
    sha256(publishingOutcomeExample.sources[0].content),
  );
  const updated = analyzeOutcome(
    {
      ...publishingOutcomeExample,
      sources: [
        { ...publishingOutcomeExample.sources[0], name: "New name" },
        {
          ...publishingOutcomeExample.sources[0],
          id: "notes",
          content: "Private notes\r\n",
        },
      ],
    },
    original,
  );
  assert.deepEqual(
    updated.sourceChanges.map(({ kind }) => kind),
    ["renamed", "added", "removed"],
  );
  assert.equal(updated.sources[0].sha256, original.sources[0].sha256);
  assert.equal(updated.sources[1].sha256, sha256("Private notes\r\n"));
  assert.notEqual(updated.sources[1].sha256, sha256("Private notes\n"));
});

test("a manual value cannot match part of a numeric value or a repeated excerpt without a locator", () => {
  const document = publishingOutcomeExample.sources[0];
  const input: OutcomeInput = {
    ...publishingOutcomeExample,
    sources: [
      {
        ...document,
        content:
          "Image data measures 120,000.\r\nVerified colour.\r\nVerified colour.",
        facts: [
          {
            criterionId: "image-width",
            value: "120",
            excerpt: "Image data measures 120,000.",
          },
          {
            criterionId: "rights-status",
            value: "Verified",
            excerpt: "Verified colour.",
          },
        ],
      },
    ],
  };
  const analysis = analyzeOutcome(input);
  assert.equal(analysis.sourceIssues.length, 2);
  assert.ok(
    analysis.options[0].checks.every(({ status }) => status === "missing"),
  );
  const facts = input.sources[0].facts!;
  facts[1] = { ...facts[1], line: 3 };
  const linked = analyzeOutcome(input);
  assert.equal(linked.sourceIssues.length, 1);
  assert.equal(linked.options[0].checks[0].evidence[0].line, 3);
});

test("numeric comparisons distinguish values that round to the same floating-point number", () => {
  const input: OutcomeInput = {
    ...planOutcomeGoal("Prepare a calibration check."),
    criteria: [
      {
        id: "clearance",
        label: "Clearance",
        target: "0.123456789012345678",
        unit: "mm",
        operator: "at_most",
        required: true,
      },
    ],
    options: [{ id: "tool", name: "Tool A" }],
    sources: [
      {
        id: "manual",
        optionId: "tool",
        name: "Report",
        content: "Clearance: 0.123456789012345679 mm",
      },
    ],
  };
  const analysis = analyzeOutcome(input);
  assert.equal(analysis.options[0].checks[0].status, "unmet");
  assert.equal(analysis.recommendation.status, "no_match");
});

test("ambiguous equal preferences stay held", () => {
  const input = {
    ...venueOutcomeExample,
    criteria: venueOutcomeExample.criteria.filter(({ required }) => required),
  };
  const analysis = analyzeOutcome(input);
  assert.equal(analysis.recommendation.status, "tie");
  assert.equal(analysis.draft.status, "held");
});

test("strict validation returns safe field-specific errors", () => {
  assert.throws(
    () =>
      parseOutcomeInput({
        ...venueOutcomeExample,
        privateMemo: "Private memo",
      }),
    (error) =>
      error instanceof OutcomeValidationError &&
      !error.message.includes("Private memo"),
  );
  assert.throws(
    () =>
      parseOutcomeInput({
        ...venueOutcomeExample,
        sources: [
          { ...venueOutcomeExample.sources[0], optionId: "missing-option" },
        ],
      }),
    (error) =>
      error instanceof OutcomeValidationError &&
      error.issues.some(({ path }) => path.join(".") === "sources.0.optionId"),
  );
});
