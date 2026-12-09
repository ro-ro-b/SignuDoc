import { DOCUMENT_REFERENCE } from "../../../../lib/demo-statement/policy.ts";

import { documentApi, requestIdPattern } from "./document-input.ts";

export type StatusChange =
  | { requestId: string; action: "replace"; replacementReference: string }
  | { requestId: string; action: "withdraw" };

export type DocumentStatus =
  | { status: "current" }
  | { status: "unavailable"; legacy: boolean }
  | {
      status: "replaced";
      effectiveAt?: string;
      replacementReference: string;
    }
  | { status: "withdrawn"; effectiveAt?: string };

export function readStatusChange(
  raw: string | null,
  reference: string,
): StatusChange | null {
  if (!raw) return null;
  try {
    const { requestId, action, replacementReference } = JSON.parse(raw);
    if (typeof requestId !== "string" || !requestIdPattern.test(requestId)) {
      return null;
    }
    if (action === "withdraw" && replacementReference === undefined) {
      return { requestId, action };
    }
    if (
      action === "replace" &&
      typeof replacementReference === "string" &&
      DOCUMENT_REFERENCE.test(replacementReference) &&
      replacementReference !== reference
    ) {
      return { requestId, action, replacementReference };
    }
  } catch {
    return null;
  }
  return null;
}

function readStatusResult(value: unknown, reference: string): DocumentStatus {
  const result = value as {
    reference?: unknown;
    documentStatus?: {
      status?: unknown;
      reason?: unknown;
      effectiveAt?: unknown;
      replacementReference?: unknown;
    };
  } | null;
  const record = result?.reference === reference ? result.documentStatus : null;
  if (record?.status === "current") return { status: "current" };
  if (record?.status === "unavailable") {
    return { status: "unavailable", legacy: record.reason === "legacy" };
  }
  const effectiveAt =
    typeof record?.effectiveAt === "string" &&
    Number.isFinite(Date.parse(record.effectiveAt))
      ? { effectiveAt: record.effectiveAt }
      : {};
  if (
    record?.status === "withdrawn" &&
    record.replacementReference === undefined
  ) {
    return { status: "withdrawn", ...effectiveAt };
  }
  if (
    record?.status === "replaced" &&
    typeof record.replacementReference === "string" &&
    DOCUMENT_REFERENCE.test(record.replacementReference) &&
    record.replacementReference !== reference
  ) {
    return {
      status: "replaced",
      ...effectiveAt,
      replacementReference: record.replacementReference,
    };
  }
  throw new Error("Invalid document status response");
}

export async function fetchDocumentStatus(
  reference: string,
  signal: AbortSignal,
  fetchStatus = fetch,
) {
  const response = await fetchStatus(`${documentApi}/${reference}/status`, {
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(65_000)]),
  });
  if (!response.ok) throw new Error("Document status unavailable");
  return readStatusResult(await response.json(), reference);
}

export async function changeDocumentStatus(
  reference: string,
  change: StatusChange,
  signal: AbortSignal,
  fetchStatus = fetch,
): Promise<
  | { state: "conflict" | "access-denied" }
  | { state: "pending" | "completed"; documentStatus: DocumentStatus }
> {
  const response = await fetchStatus(`${documentApi}/${reference}/status`, {
    body: JSON.stringify(change),
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    method: "POST",
    signal: AbortSignal.any([signal, AbortSignal.timeout(65_000)]),
  });
  if (response.status === 409) return { state: "conflict" };
  if (response.status === 401 || response.status === 403) {
    return { state: "access-denied" };
  }
  if (!response.ok) throw new Error("Status change outcome uncertain");

  const result = await response.json();
  const documentStatus = readStatusResult(result, reference);
  if (result.status === "pending") return { state: "pending", documentStatus };
  if (
    result.status === "completed" &&
    (change.action === "withdraw"
      ? documentStatus.status === "withdrawn"
      : documentStatus.status === "replaced" &&
        documentStatus.replacementReference === change.replacementReference)
  ) {
    return { state: "completed", documentStatus };
  }
  throw new Error("Invalid status change response");
}
