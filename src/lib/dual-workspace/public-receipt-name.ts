import { randomBytes } from "node:crypto";

export function newPublicReceiptName(): string {
  return `receipt-${randomBytes(16).toString("hex")}`;
}

/** Stored names select their original metadata on retries and readback. */
export function receiptMetadata(
  templateName: string,
  legacyMetadata: Record<string, string>,
): Record<string, string> {
  return /^receipt-[0-9a-f]{32}$/.test(templateName)
    ? { name: "Receipt" }
    : legacyMetadata;
}
