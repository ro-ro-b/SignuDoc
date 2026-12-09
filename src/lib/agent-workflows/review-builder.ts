import { canonicalJson } from "../utils/canonical-json.ts";
import {
  defaultWorkflowReceiptVisibility,
  validateWorkflowDeclaration,
  validateWorkflowOutput,
  workflowSha256,
  type WorkflowAssertion,
  type WorkflowDeclaration,
  type WorkflowField,
  type WorkflowScalar,
} from "./definition.ts";

export type ReviewField = {
  name: string;
  type: WorkflowField["type"];
  check: "manual" | "exact" | "difference";
  expected: string;
  first: string;
  second: string;
};
export type ReviewBuilder = {
  id: string;
  title: string;
  source: string;
  fields: ReviewField[];
};

export const maxReviewFields = 8;
const prefix = "custom-review-";
const sourceName = "source_reference";

export function emptyReviewField(): ReviewField {
  return {
    name: "",
    type: "string",
    check: "manual",
    expected: "",
    first: "",
    second: "",
  };
}

export function newReview(id: string): ReviewBuilder {
  return {
    id: prefix + id,
    title: "",
    source: "",
    fields: [emptyReviewField()],
  };
}

function numberValue(raw: string, label: string) {
  const value = Number(raw);
  if (!raw.trim() || !Number.isFinite(value))
    throw Error(`Enter a number for ${label}.`);
  return value;
}

function fieldValue(
  raw: string,
  field: WorkflowField,
  label: string,
): WorkflowScalar {
  if (field.type === "number") return numberValue(raw, label);
  if (field.type === "boolean") {
    if (raw === "true" || raw === "false") return raw === "true";
    throw Error(`Choose Yes or No for ${label}.`);
  }
  return raw;
}

export function assembleReview(builder: ReviewBuilder): WorkflowDeclaration {
  if (!builder.title.trim()) throw Error("Enter a review title.");
  if (!builder.source.trim())
    throw Error(
      "Enter the document or evidence reference the recipient should use.",
    );
  if (!builder.fields.length || builder.fields.length > maxReviewFields) {
    throw Error(`Add between 1 and ${maxReviewFields} response fields.`);
  }
  const inputs: WorkflowField[] = [
    { name: sourceName, type: "string", required: true },
  ];
  const values: Record<string, WorkflowScalar> = {
    [sourceName]: builder.source.trim(),
  };
  const outputs: WorkflowField[] = [];
  const assertions: WorkflowAssertion[] = [];
  for (const [index, field] of builder.fields.entries()) {
    const label = field.name.trim();
    const name = label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/_+$/, "");
    if (!/^[a-z][a-z0-9_]{0,47}$/.test(name) || name === "constructor") {
      throw Error(
        `Give response field ${index + 1} a name that starts with a letter and is up to 48 characters.`,
      );
    }
    if (outputs.some((output) => output.name === name)) {
      throw Error(
        `Use a different name for “${label}”. Response names must be unique.`,
      );
    }
    const output: WorkflowField = { name, type: field.type, required: true };
    outputs.push(output);
    if (field.check === "exact") {
      if (field.expected === "")
        throw Error(`Enter an expected value for “${label}”.`);
      assertions.push({
        kind: "equals_literal",
        output: name,
        value: fieldValue(field.expected, output, label),
      });
    } else if (field.check === "difference") {
      if (field.type !== "number")
        throw Error(
          `Use a number response for the “${label}” difference check.`,
        );
      const minuend = name + "_first";
      const subtrahend = name + "_second";
      inputs.push(
        { name: minuend, type: "number", required: true },
        { name: subtrahend, type: "number", required: true },
      );
      values[minuend] = numberValue(
        field.first,
        `the starting value of “${label}”`,
      );
      values[subtrahend] = numberValue(
        field.second,
        `the number to subtract for “${label}”`,
      );
      if (
        !Number.isFinite(Number(values[minuend]) - Number(values[subtrahend]))
      ) {
        throw Error(`Enter values for “${label}” with a finite difference.`);
      }
      assertions.push({ kind: "subtract", output: name, minuend, subtrahend });
    }
  }
  const workflow = defaultWorkflowReceiptVisibility(
    validateWorkflowDeclaration({
      definition: {
        version: 1,
        id: builder.id,
        title: builder.title,
        inputs,
        outputs,
        assertions,
      },
      inputs: values,
    }),
  );
  if (
    new TextEncoder().encode(reviewTemplateJson(workflow)).byteLength > 24_000
  ) {
    throw Error(
      "Shorten the evidence reference or expected values to keep the review template under 24 KB.",
    );
  }
  return workflow;
}

export function reviewTemplateJson(workflow: WorkflowDeclaration) {
  return JSON.stringify(workflow, null, 2);
}

export function editableReview(value: unknown): ReviewBuilder | null {
  try {
    const workflow = validateWorkflowDeclaration(value);
    const { id, title, outputs, assertions } = workflow.definition;
    if (!id.startsWith(prefix)) return null;
    const fields: ReviewField[] = outputs.map((output) => {
      const assertion = assertions.find((item) => item.output === output.name);
      const field = {
        ...emptyReviewField(),
        name: output.name,
        type: output.type,
      };
      if (assertion?.kind === "equals_literal")
        return { ...field, check: "exact", expected: String(assertion.value) };
      if (assertion?.kind === "subtract")
        return {
          ...field,
          check: "difference",
          first: String(workflow.inputs[assertion.minuend]),
          second: String(workflow.inputs[assertion.subtrahend]),
        };
      return field;
    });
    const builder = {
      id,
      title,
      source: String(workflow.inputs[sourceName] ?? ""),
      fields,
    };
    // Leave custom uploads with unsupported options, revisions or rules in their original editor.
    return canonicalJson(assembleReview(builder)) === canonicalJson(workflow)
      ? builder
      : null;
  } catch {
    return null;
  }
}

export async function testReviewResponse(
  workflow: WorkflowDeclaration,
  answers: Readonly<Record<string, string>>,
) {
  const outputs: Record<string, WorkflowScalar> = {};
  for (const field of workflow.definition.outputs) {
    const raw = answers[field.name];
    if (raw !== undefined && raw !== "") {
      outputs[field.name] = fieldValue(
        raw,
        field,
        field.name.replaceAll("_", " "),
      );
    }
  }
  const workflowSha = await workflowSha256(workflow);
  const validated = await validateWorkflowOutput(workflow, {
    workflowSha256: workflowSha,
    outputs,
  });
  return { workflowSha256: workflowSha, outputs: validated };
}
