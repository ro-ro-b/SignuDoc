import { documentLabels, type DocumentIssue } from "./document-input.ts";
import type { DocumentStatus } from "./document-status.ts";

export type IssuanceFilter = "all" | "pending" | "issued";
export function documentTypeLabel(document: DocumentIssue) {
  if (document.documentType !== "other")
    return documentLabels[document.documentType];
  return document.issuerHeld ? "Document" : "PDF document";
}

export function matchesDocumentSearch(document: DocumentIssue, query: string) {
  return (
    !query ||
    [
      document.privateTitle,
      document.reference,
      document.requestId,
      documentLabels[document.documentType],
      documentTypeLabel(document),
    ].some((value) => value?.toLowerCase().includes(query))
  );
}

export function documentLifecycle(
  document: DocumentIssue,
  readback: DocumentStatus | null | undefined,
) {
  if (document.status === "pending") return "pending";
  if (
    document.statusAvailable === false ||
    (readback?.status === "unavailable" && readback.legacy)
  )
    return "untracked";
  if (readback === undefined) return "unchecked";
  if (readback === null || readback.status === "unavailable")
    return "unconfirmed";
  return readback.status;
}

export function matchesIssuanceFilter(
  document: DocumentIssue,
  issuance: IssuanceFilter,
) {
  return issuance === "all" || document.status === issuance;
}
