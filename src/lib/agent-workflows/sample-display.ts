import { formatMinor } from "../managed-provider/operations/money.ts";
import type { WorkflowScalar } from "./definition.ts";

const sampleId = "qs-1048-revision-evidence-review";

const sampleLabels: Record<string, string> = {
  original_ref: "Original agreement reference",
  original_pdf_sha256: "Original PDF fingerprint (SHA-256)",
  original_minor: "Original quote total",
  revised_ref: "Revised agreement reference",
  revised_pdf_sha256: "Revised PDF fingerprint (SHA-256)",
  revised_minor: "Revised quote total",
  change_minor: "Change in quote total",
  scope_answer: "Is the return visit included?",
};

export function isQuoteReviewSample(definitionId: string): boolean {
  return definitionId === sampleId;
}

export function isSampleCurrencyField(definitionId: string, field: string) {
  return (
    isQuoteReviewSample(definitionId) &&
    ["original_minor", "revised_minor", "change_minor"].includes(field)
  );
}

export function sampleFieldLabel(definitionId: string, field: string) {
  return isQuoteReviewSample(definitionId) && Object.hasOwn(sampleLabels, field)
    ? sampleLabels[field]
    : field.replaceAll("_", " ");
}

export function sampleWorkflowValue(
  definitionId: string,
  field: string,
  value: WorkflowScalar,
): string {
  if (
    !isSampleCurrencyField(definitionId, field) ||
    typeof value !== "number"
  ) {
    return String(value);
  }
  return Number.isSafeInteger(value)
    ? formatMinor(value, "AUD")
    : `${value} Australian cents`;
}

export function sampleAmountMinor(value: string): number {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (match) {
    const [, sign, dollars, cents = ""] = match;
    const amount = Number(sign + dollars + cents.padEnd(2, "0"));
    if (Number.isSafeInteger(amount)) return amount;
  }
  throw Error(
    "Enter an Australian dollar amount with up to two decimal places.",
  );
}
