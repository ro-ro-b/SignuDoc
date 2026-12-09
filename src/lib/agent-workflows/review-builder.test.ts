import assert from "node:assert/strict";
import test from "node:test";
import { checkedWorkflow } from "../../../scripts/agent-private-jobs/request-draft.mjs";
import { validateWorkflowOutput, workflowSha256 } from "./definition.ts";
import {
  assembleReview,
  editableReview,
  emptyReviewField,
  newReview,
  reviewTemplateJson,
  testReviewResponse,
  type ReviewBuilder,
} from "./review-builder.ts";

const builder: ReviewBuilder = {
  ...newReview("8e249b1a-c6c9-4582-b646-327fb74e9b3c"),
  title: "Review a quote revision",
  source: "Fictional quote PR-178, revisions 1 and 2",
  fields: [
    {
      ...emptyReviewField(),
      name: "Document reference",
      check: "exact",
      expected: "PR-178",
    },
    {
      ...emptyReviewField(),
      name: "Price change cents",
      type: "number",
      check: "difference",
      first: "24500",
      second: "21500",
    },
    {
      ...emptyReviewField(),
      name: "Includes a return visit",
      type: "boolean",
      check: "exact",
      expected: "false",
    },
    { ...emptyReviewField(), name: "Reviewer notes" },
  ],
};
const passingResponse = {
  document_reference: "PR-178",
  price_change_cents: "3000",
  includes_a_return_visit: "false",
  reviewer_notes: "The signed revision also updates the payment terms.",
};

test("a browser test checks the exact declaration that can be attached and reimported", async () => {
  const workflow = assembleReview(builder);
  const tested = await testReviewResponse(workflow, passingResponse);
  assert.equal(tested.outputs.price_change_cents, 3000);
  assert.equal(tested.outputs.includes_a_return_visit, false);
  assert.equal(tested.workflowSha256, await workflowSha256(workflow));

  const downloaded = reviewTemplateJson(workflow);
  assert.match(downloaded, /Fictional quote PR-178/);
  assert.match(downloaded, /24500/);
  assert.doesNotMatch(downloaded, /updates the payment terms/);
  assert.deepEqual(checkedWorkflow(JSON.parse(downloaded)), workflow);
  assert.deepEqual(
    await validateWorkflowOutput(workflow, tested),
    tested.outputs,
  );
});

test("rehearsal fails for an absent or incorrect response using the delivery checker", async () => {
  const workflow = assembleReview(builder);
  await assert.rejects(
    testReviewResponse(workflow, { ...passingResponse, reviewer_notes: "" }),
    /missing reviewer_notes/,
  );
  await assert.rejects(
    testReviewResponse(workflow, {
      ...passingResponse,
      document_reference: "Wrong version",
    }),
    /document_reference must equal/,
  );
  await assert.rejects(
    testReviewResponse(workflow, {
      ...passingResponse,
      price_change_cents: "1",
    }),
    /price_change_cents must equal/,
  );
  await assert.rejects(
    testReviewResponse(workflow, {
      ...passingResponse,
      includes_a_return_visit: "true",
    }),
    /includes_a_return_visit must equal/,
  );
});

test("builder-owned workflows can be edited without rewriting unsupported partner definitions", () => {
  const workflow = assembleReview(builder);
  const editable = editableReview(workflow);
  assert.ok(editable);
  assert.deepEqual(assembleReview(editable), workflow);
  assert.equal(
    editableReview({
      ...workflow,
      definition: { ...workflow.definition, allowCorrections: false },
    }),
    null,
  );
  assert.equal(
    editableReview({
      ...workflow,
      definition: { ...workflow.definition, id: "partner-review" },
    }),
    null,
  );
});

test("incomplete and ambiguous field designs cannot become a declared workflow", () => {
  assert.throws(() => assembleReview({ ...builder, source: " " }), /reference/);
  assert.throws(
    () =>
      assembleReview({
        ...builder,
        fields: [
          builder.fields[0],
          { ...emptyReviewField(), name: "Document-reference" },
        ],
      }),
    /unique/,
  );
  assert.throws(
    () =>
      assembleReview({
        ...builder,
        fields: [{ ...builder.fields[1], first: "" }],
      }),
    /starting value/,
  );
});
