import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultWorkflowReceiptVisibility,
  validateWorkflowOutput,
  validateWorkflowDeclaration,
  workflowSha256,
} from "./definition.ts";

const declaration = {
  definition: {
    version: 1 as const,
    id: "settlement-difference",
    title: "Settlement difference",
    inputs: [
      { name: "gross", type: "number" as const },
      { name: "paid", type: "number" as const },
    ],
    outputs: [{ name: "difference", type: "number" as const }],
    assertions: [
      {
        kind: "subtract" as const,
        output: "difference",
        minuend: "gross",
        subtrahend: "paid",
      },
    ],
  },
  inputs: { gross: 185000, paid: 125000 },
};
test("workflow v1 pins typed inputs and proves a subtract output", async () => {
  const pinned = validateWorkflowDeclaration(declaration);
  const workflowSha = await workflowSha256(pinned);
  assert.deepEqual(
    await validateWorkflowOutput(pinned, {
      workflowSha256: workflowSha,
      outputs: { difference: 60000 },
    }),
    { difference: 60000 },
  );
  await assert.rejects(() =>
    validateWorkflowOutput(pinned, {
      workflowSha256: workflowSha,
      outputs: { difference: 60001 },
    }),
  );
});
test("workflow declarations reject executable surface and undeclared values", async () => {
  assert.throws(() =>
    validateWorkflowDeclaration({
      ...declaration,
      definition: { ...declaration.definition, url: "https://bad.example" },
    }),
  );
  const pinned = validateWorkflowDeclaration(declaration);
  const workflowSha = await workflowSha256(pinned);
  await assert.rejects(() =>
    validateWorkflowOutput(pinned, {
      workflowSha256: workflowSha,
      outputs: { difference: 60000, extra: true },
    }),
  );
});
test("a new revision can share an ID without changing the first declaration", () => {
  const first = validateWorkflowDeclaration(declaration);
  const second = validateWorkflowDeclaration({
    ...declaration,
    definition: { ...declaration.definition, revision: 2 },
  });
  assert.equal(first.definition.revision, 1);
  assert.equal(second.definition.revision, 2);
});
test("creation default adds a fingerprint without changing legacy declarations", () => {
  const legacy = validateWorkflowDeclaration(declaration);
  assert.equal("receiptVisibility" in legacy, false);
  assert.equal(
    defaultWorkflowReceiptVisibility(legacy).receiptVisibility,
    "fingerprint",
  );
  assert.equal("receiptVisibility" in legacy, false);
  assert.equal(
    validateWorkflowDeclaration({
      ...declaration,
      receiptVisibility: "fingerprint",
    }).receiptVisibility,
    "fingerprint",
  );
  assert.throws(() =>
    validateWorkflowDeclaration({
      ...declaration,
      receiptVisibility: "public",
    }),
  );
});
