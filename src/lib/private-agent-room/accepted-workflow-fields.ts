import type { WorkflowScalar } from "../agent-workflows/definition.ts";

const fingerprintField = /sha_?256|(?:^|_)(?:fingerprint|hash)(?:_|$)/i;
const fingerprintValue = /^(?:0x)?[a-f\d]{64}$/i;
const referenceField = /(?:^|_)(?:ref|id|revision)(?:_|$)/;
const outcomeField =
  /(?:^|_)(?:answer|conclusion|decision|finding|findings|outcome|recommendation|result|summary)(?:_|$)/;

function priority([field, value]: [string, WorkflowScalar]) {
  if (referenceField.test(field)) return 3;
  if (outcomeField.test(field)) return 0;
  if (typeof value === "string" && value.trim().split(/\s+/).length >= 6)
    return 1;
  return 2;
}

export function acceptedWorkflowFields(
  outputs: Record<string, WorkflowScalar>,
) {
  return Object.entries(outputs)
    .filter(
      ([field, value]) =>
        !fingerprintField.test(field) &&
        (typeof value !== "string" ||
          (value.trim() && !fingerprintValue.test(value.trim()))),
    )
    .sort((a, b) => priority(a) - priority(b))
    .slice(0, 4);
}
