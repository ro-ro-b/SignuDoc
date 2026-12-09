import assert from "node:assert/strict";
import { test } from "node:test";

import { acceptedWorkflowFields } from "./accepted-workflow-fields.ts";

test("prioritizes recorded answers and sentences above references on the accepted result", () => {
  const outputs = {
    original_ref: "Q-1048",
    revised_ref: "Q-1048-R2",
    original_pdf_sha256: "a".repeat(64),
    change_minor: 24000,
    customer_note: "The revised quote includes a second technician.",
    original_minor: 100000,
    scope_answer: "Return visit included.",
    empty_result: "   ",
    evidence: "b".repeat(64),
  };
  assert.deepEqual(acceptedWorkflowFields(outputs), [
    ["scope_answer", outputs.scope_answer],
    ["customer_note", outputs.customer_note],
    ["change_minor", outputs.change_minor],
    ["original_minor", outputs.original_minor],
  ]);
});

test("keeps the comparison answer and quote change ahead of references", () => {
  const outputs = {
    original_ref: "Q-1048",
    revised_ref: "Q-1048-R2",
    change_minor: 24000,
    scope_answer: "Return visit included.",
  };
  assert.deepEqual(acceptedWorkflowFields(outputs), [
    ["scope_answer", outputs.scope_answer],
    ["change_minor", outputs.change_minor],
    ["original_ref", outputs.original_ref],
    ["revised_ref", outputs.revised_ref],
  ]);
});
