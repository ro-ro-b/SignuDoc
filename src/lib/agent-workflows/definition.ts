import { z } from "zod";
import { canonicalJson } from "../utils/canonical-json.ts";

/**
 * A deliberately data-only, versioned workflow declaration.  It is stored
 * with the private brief and is never interpreted as JavaScript, a URL, or a
 * tool invocation.  Adding a future workflow version must be an explicit
 * schema branch rather than changing this one.
 */
const name = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const label = z.string().trim().min(1).max(120);
export const workflowScalar = z.union([
  z.string().max(4_000),
  z.number().finite(),
  z.boolean(),
]);
export type WorkflowScalar = z.infer<typeof workflowScalar>;

export const workflowField = z
  .strictObject({
    name,
    type: z.enum(["string", "number", "boolean"]),
    required: z.boolean().optional().default(true),
  })
  .superRefine((field, issue) => {
    if (field.name === "__proto__" || field.name === "constructor")
      issue.addIssue({ code: "custom", message: "Use a safe field name." });
  });
export type WorkflowField = z.infer<typeof workflowField>;

const equalsInput = z.strictObject({
  kind: z.literal("equals_input"),
  output: name,
  input: name,
});
const differentFromInput = z.strictObject({
  kind: z.literal("different_from_input"),
  output: name,
  input: name,
});
const equalsLiteral = z.strictObject({
  kind: z.literal("equals_literal"),
  output: name,
  value: workflowScalar,
});
const subtract = z.strictObject({
  kind: z.literal("subtract"),
  output: name,
  minuend: name,
  subtrahend: name,
});
export const workflowAssertion = z.discriminatedUnion("kind", [
  equalsInput,
  differentFromInput,
  equalsLiteral,
  subtract,
]);
export type WorkflowAssertion = z.infer<typeof workflowAssertion>;

const uniqueFields = (
  fields: WorkflowField[],
  field: "inputs" | "outputs",
  ctx: z.RefinementCtx,
) => {
  const seen = new Set<string>();
  fields.forEach((entry, index) => {
    if (seen.has(entry.name))
      ctx.addIssue({
        code: "custom",
        path: [field, index, "name"],
        message: "Field names must be unique.",
      });
    seen.add(entry.name);
  });
};
export const workflowDefinitionV1 = z
  .strictObject({
    version: z.literal(1),
    id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    revision: z.number().int().positive().max(1_000_000).default(1),
    title: label,
    inputs: z.array(workflowField).min(1).max(24),
    outputs: z.array(workflowField).min(1).max(24),
    assertions: z.array(workflowAssertion).max(48),
    allowClarification: z.boolean().optional().default(true),
    allowCorrections: z.boolean().optional().default(true),
  })
  .superRefine((definition, ctx) => {
    uniqueFields(definition.inputs, "inputs", ctx);
    uniqueFields(definition.outputs, "outputs", ctx);
    const inputs = new Map(
      definition.inputs.map((field) => [field.name, field]),
    );
    const outputs = new Map(
      definition.outputs.map((field) => [field.name, field]),
    );
    definition.assertions.forEach((assertion, index) => {
      if (!outputs.has(assertion.output))
        ctx.addIssue({
          code: "custom",
          path: ["assertions", index, "output"],
          message: "Assertion output must be declared.",
        });
      if ("input" in assertion && !inputs.has(assertion.input))
        ctx.addIssue({
          code: "custom",
          path: ["assertions", index, "input"],
          message: "Assertion input must be declared.",
        });
      if (
        assertion.kind === "subtract" &&
        (!inputs.has(assertion.minuend) || !inputs.has(assertion.subtrahend))
      )
        ctx.addIssue({
          code: "custom",
          path: ["assertions", index],
          message: "Subtract fields must be declared inputs.",
        });
    });
  });
export type WorkflowDefinitionV1 = z.infer<typeof workflowDefinitionV1>;

function typedRecord(
  fields: WorkflowField[],
  values: unknown,
  kind: string,
): Record<string, WorkflowScalar> {
  if (!values || typeof values !== "object" || Array.isArray(values))
    throw Error(`Workflow ${kind} must be an object.`);
  const source = values as Record<string, unknown>;
  const known = new Set(fields.map((field) => field.name));
  if (Object.keys(source).some((key) => !known.has(key)))
    throw Error(`Workflow ${kind} contains an undeclared field.`);
  const parsed: Record<string, WorkflowScalar> = {};
  for (const field of fields) {
    const value = source[field.name];
    if (value === undefined) {
      if (field.required)
        throw Error(`Workflow ${kind} is missing ${field.name}.`);
      continue;
    }
    if (
      typeof value !== field.type ||
      (field.type === "number" && !Number.isFinite(value))
    )
      throw Error(`Workflow ${kind} field ${field.name} has the wrong type.`);
    parsed[field.name] = value as WorkflowScalar;
  }
  return parsed;
}

export const workflowBinding = z.strictObject({
  definition: workflowDefinitionV1,
  inputs: z.record(name, workflowScalar),
  // Existing signed declarations may predate this field. Only new drafts and
  // job creation apply the default.
  receiptVisibility: z.literal("fingerprint").optional(),
});
export type WorkflowDeclaration = z.infer<typeof workflowBinding>;
export const workflowDeclaration = workflowBinding;

export function validateWorkflowDeclaration(
  value: unknown,
): WorkflowDeclaration {
  const parsed = workflowBinding.safeParse(value);
  if (!parsed.success)
    throw Error("Use a valid version 1 workflow declaration.");
  return {
    ...parsed.data,
    inputs: typedRecord(
      parsed.data.definition.inputs,
      parsed.data.inputs,
      "inputs",
    ),
  };
}

/**
 * New workflow reviews publish one salted fingerprint when their acceptance is
 * recorded. This is intentionally separate from validation: stored v1
 * declarations without this field are historic, signed bytes and must retain
 * their original hash and verification behaviour.
 */
export function defaultWorkflowReceiptVisibility(
  declaration: WorkflowDeclaration,
): WorkflowDeclaration {
  return declaration.receiptVisibility === "fingerprint"
    ? declaration
    : { ...declaration, receiptVisibility: "fingerprint" };
}

/** The signed file has one exact JSON object: `{ "workflowSha256": "…", "outputs": { ... } }`. */
function parseWorkflowOutput(definition: WorkflowDefinitionV1, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Workflow delivery must be a JSON object.");
  const root = value as Record<string, unknown>;
  if (
    Object.keys(root).length !== 2 ||
    !("outputs" in root) ||
    !/^[0-9a-f]{64}$/.test(String(root.workflowSha256))
  )
    throw Error(
      "Workflow delivery must contain its workflowSha256 and outputs only.",
    );
  const outputs = typedRecord(definition.outputs, root.outputs, "outputs");
  return outputs;
}

/** Browser- and server-compatible commitment to the pinned declaration. */
export async function workflowSha256(binding: WorkflowDeclaration) {
  const bytes = new TextEncoder().encode(canonicalJson(binding));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function validateWorkflowOutput(
  declaration: WorkflowDeclaration,
  value: unknown,
) {
  const outputs = parseWorkflowOutput(declaration.definition, value);
  const supplied = (value as { workflowSha256: string }).workflowSha256;
  if (supplied !== (await workflowSha256(declaration)))
    throw Error(
      "Workflow delivery does not bind the pinned declaration and inputs.",
    );
  for (const assertion of declaration.definition.assertions) {
    const output = outputs[assertion.output];
    if (
      assertion.kind === "equals_input" &&
      output !== declaration.inputs[assertion.input]
    )
      throw Error(`${assertion.output} must equal input ${assertion.input}.`);
    if (
      assertion.kind === "different_from_input" &&
      output === declaration.inputs[assertion.input]
    )
      throw Error(
        `${assertion.output} must differ from input ${assertion.input}.`,
      );
    if (assertion.kind === "equals_literal" && output !== assertion.value)
      throw Error(`${assertion.output} must equal the declared literal.`);
    if (assertion.kind === "subtract") {
      const left = declaration.inputs[assertion.minuend];
      const right = declaration.inputs[assertion.subtrahend];
      if (
        typeof left !== "number" ||
        typeof right !== "number" ||
        output !== left - right
      )
        throw Error(
          `${assertion.output} must equal ${assertion.minuend} minus ${assertion.subtrahend}.`,
        );
    }
  }
  return outputs;
}

export const assertWorkflowOutput = validateWorkflowOutput;
