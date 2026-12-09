import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  validateWorkflowDeclaration,
  validateWorkflowOutput,
  workflowSha256,
} from "./definition.ts";
import {
  sampleAmountMinor,
  sampleFieldLabel,
  sampleWorkflowValue,
} from "./sample-display.ts";

test("the quote review shows AUD while its signed output retains Australian cents", async () => {
  const file = new URL(
    "../../../examples/agent-workflows/qs-1048-evidence-review.json",
    import.meta.url,
  );
  const workflow = validateWorkflowDeclaration(
    JSON.parse(readFileSync(file, "utf8")),
  );
  const id = workflow.definition.id;
  assert.equal(sampleFieldLabel(id, "original_minor"), "Original quote total");
  assert.equal(
    sampleWorkflowValue(id, "original_minor", workflow.inputs.original_minor),
    "AUD 1,250.00",
  );
  assert.equal(
    sampleWorkflowValue(id, "revised_minor", workflow.inputs.revised_minor),
    "AUD 1,850.00",
  );
  assert.equal(
    sampleWorkflowValue("partner-workflow", "original_minor", 125000),
    "125000",
  );

  const outputs = {
    original_ref: workflow.inputs.original_ref,
    revised_ref: workflow.inputs.revised_ref,
    change_minor: sampleAmountMinor("600.00"),
    scope_answer: "Yes",
  };
  await validateWorkflowOutput(workflow, {
    outputs,
    workflowSha256: await workflowSha256(workflow),
  });
  assert.equal(outputs.change_minor, 60000);
  assert.equal(sampleAmountMinor("-0.05"), -5);
  assert.throws(() => sampleAmountMinor("42.371"), /two decimal places/);
});
