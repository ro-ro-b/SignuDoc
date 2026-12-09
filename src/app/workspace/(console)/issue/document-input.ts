import {
  DOCUMENT_MAX_PDF_BYTES,
  DOCUMENT_REFERENCE,
  DOCUMENT_TYPES,
  readDocumentDualReferences,
  type DocumentDualReferences,
  type DocumentType,
} from "../../../../lib/demo-statement/policy.ts";

import { ISSUANCE_MAX_FILE_BYTES } from "../../../../../public/verify/statement/file-limits.mjs";
import { detectIssuanceFileType } from "../../../../../public/verify/statement/file-type.mjs";
import {
  issuerDocumentLabels,
  readVerificationReferences,
  sha256,
} from "../../../../../public/verify/statement/receipt.mjs";

export const documentApi = "/api/workspace/documents";
export const privateTitleMaxLength = 120;

export { documentVerificationPath } from "../../../../lib/demo-statement/policy.ts";
export const documentLabels: Record<DocumentType, string> = issuerDocumentLabels;

export const supportedIssuanceFiles =
  ".pdf,application/pdf,.png,image/png,.jpg,.jpeg,image/jpeg";

export const requestIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const sha256Pattern = /^[a-f0-9]{64}$/;

type RequestDetails = {
  requestId: string;
  documentType: DocumentType;
  createdAt?: string;
  privateTitle?: string;
  issuedAt?: string;
};
export type PendingDocument = RequestDetails & {
  status: "pending";
  reference?: string;
  fileSha256?: string;
  issuerHeld?: true;
};
export type IssuedDocument = RequestDetails & {
  status: "issued";
  reference: string;
  dualReferences?: DocumentDualReferences;
  postQuantumReceipt?: true;
  statusAvailable?: boolean;
} & (
    | { downloadUrl: string; issuerHeld?: never; fileSha256?: never }
    | { issuerHeld: true; fileSha256: string; downloadUrl?: never }
  );
export type DocumentIssue = PendingDocument | IssuedDocument;

const automaticRecheckDelays = [2_000, 5_000, 10_000];

export function automaticDocumentRecheck(
  pending: PendingDocument | null,
  attempts: number,
) {
  return pending?.reference ? automaticRecheckDelays[attempts] : undefined;
}

export function mergeDocumentHistory(
  local: readonly DocumentIssue[],
  server: readonly DocumentIssue[],
): DocumentIssue[] {
  const byRequest = new Map<string, DocumentIssue>();
  for (const issue of [...local, ...server]) {
    const previous = byRequest.get(issue.requestId);
    if (previous?.status === "issued" && issue.status === "pending") continue;
    if (
      issue.status === "pending" &&
      previous?.status === "pending" &&
      previous.documentType === issue.documentType &&
      (!previous.reference ||
        !issue.reference ||
        previous.reference === issue.reference)
    ) {
      byRequest.set(issue.requestId, {
        ...issue,
        reference: issue.reference ?? previous.reference,
        fileSha256: issue.fileSha256 ?? previous.fileSha256,
        ...(previous.privateTitle &&
          !issue.privateTitle && { privateTitle: previous.privateTitle }),
      });
    } else {
      byRequest.set(issue.requestId, issue);
    }
  }
  return [...byRequest.values()];
}

export function isDocumentType(value: unknown): value is DocumentType {
  return DOCUMENT_TYPES.some((type) => type === value);
}

export function normalizePrivateTitle(value: unknown) {
  if (typeof value !== "string") return undefined;
  const title = value.trim();
  return title && title.length <= privateTitleMaxLength ? title : undefined;
}

export function readDocumentIssue(value: unknown): DocumentIssue | null {
  if (!value || typeof value !== "object") return null;
  const {
    requestId,
    documentType,
    reference,
    status,
    downloadUrl,
    createdAt,
    issuedAt,
    privateTitle: rawTitle,
    statusAvailable,
    issuerHeld,
    fileSha256,
    dualReferences: rawDualReferences,
    postQuantumReceipt,
  } = value as Record<string, unknown>;
  if (
    typeof requestId !== "string" ||
    !requestIdPattern.test(requestId) ||
    !isDocumentType(documentType) ||
    typeof reference !== "string" ||
    !DOCUMENT_REFERENCE.test(reference)
  ) {
    return null;
  }
  const privateTitle = normalizePrivateTitle(rawTitle);
  const fields = {
    requestId,
    documentType,
    reference,
    ...(privateTitle && { privateTitle }),
    ...(typeof createdAt === "string" &&
      Number.isFinite(Date.parse(createdAt)) && { createdAt }),
  };
  const local = issuerHeld === true;
  if (
    local &&
    (typeof fileSha256 !== "string" ||
      !sha256Pattern.test(fileSha256) ||
      downloadUrl !== undefined)
  ) {
    return null;
  }
  const localFields =
    local && typeof fileSha256 === "string"
      ? { issuerHeld: true as const, fileSha256 }
      : null;
  if (status === "pending") return { ...fields, ...localFields, status };
  if (status !== "issued") return null;
  const dualReferences = readDocumentDualReferences(rawDualReferences);
  const receipt = {
    ...fields,
    status,
    ...(typeof issuedAt === "string" &&
      Number.isFinite(Date.parse(issuedAt)) && { issuedAt }),
    ...(dualReferences && { dualReferences }),
    ...(postQuantumReceipt === true && { postQuantumReceipt: true as const }),
    ...(typeof statusAvailable === "boolean" && { statusAvailable }),
  } as const;
  if (localFields) return { ...receipt, ...localFields };
  if (downloadUrl === `${documentApi}/${reference}`) {
    return { ...receipt, downloadUrl };
  }
  return null;
}

export function readDocumentHistory(value: unknown, workspaceId: string) {
  if (!value || typeof value !== "object") return null;
  const result = value as { workspaceId?: unknown; documents?: unknown };
  if (result.workspaceId !== workspaceId || !Array.isArray(result.documents)) {
    return null;
  }
  return result.documents
    .map(readDocumentIssue)
    .filter((document): document is DocumentIssue => document !== null);
}

export function readPendingDocument(
  raw: string | null,
): PendingDocument | null {
  if (!raw) return null;
  try {
    const {
      requestId,
      documentType,
      reference,
      fileSha256,
      issuerHeld,
      privateTitle: rawTitle,
    } = JSON.parse(raw);
    const privateTitle = normalizePrivateTitle(rawTitle);
    if (
      typeof requestId !== "string" ||
      !requestIdPattern.test(requestId) ||
      !isDocumentType(documentType) ||
      (reference !== undefined &&
        (typeof reference !== "string" ||
          !DOCUMENT_REFERENCE.test(reference))) ||
      (fileSha256 !== undefined &&
        (typeof fileSha256 !== "string" || !sha256Pattern.test(fileSha256))) ||
      (!reference && !fileSha256)
    ) {
      return null;
    }
    return {
      requestId,
      documentType,
      reference,
      fileSha256,
      ...(issuerHeld === true && { issuerHeld: true as const }),
      ...(privateTitle && { privateTitle }),
      status: "pending",
    };
  } catch {
    return null;
  }
}

export async function snapshotIssuanceFile(
  chosen: File,
  legacyPdfOnly: boolean,
) {
  const maxBytes = legacyPdfOnly
    ? DOCUMENT_MAX_PDF_BYTES
    : ISSUANCE_MAX_FILE_BYTES;
  if (chosen.size > maxBytes) {
    throw new Error(
      legacyPdfOnly
        ? "Choose a PDF no larger than 2 MiB."
        : "Choose a PDF, PNG or JPEG no larger than 20 MiB.",
    );
  }
  const buffer = await chosen.arrayBuffer().catch(() => {
    throw new Error("SignuDoc couldn’t read this file.");
  });
  const type = detectIssuanceFileType(new Uint8Array(buffer));
  if (!type || (legacyPdfOnly && type !== "application/pdf")) {
    throw new Error(
      legacyPdfOnly
        ? "Choose a valid PDF file."
        : "Choose a valid PDF, PNG or JPEG file.",
    );
  }
  return new File([buffer], chosen.name, { type });
}

export async function prepareIssuerHeldFile(file: File) {
  if (file.size > ISSUANCE_MAX_FILE_BYTES) {
    throw new Error("Choose a PDF, PNG or JPEG no larger than 20 MiB.");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = detectIssuanceFileType(bytes);
  if (!type) throw new Error("Choose a valid PDF, PNG or JPEG file.");
  if (type === "application/pdf" && readVerificationReferences(bytes).size) {
    throw new Error("Choose a PDF without an existing SignuDoc reference.");
  }
  return { fileSha256: await sha256(bytes) };
}

export async function preparePdf(file: File) {
  if (file.size > DOCUMENT_MAX_PDF_BYTES) {
    throw new Error("Choose a PDF no larger than 2 MiB.");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!new TextDecoder().decode(bytes.subarray(0, 1024)).includes("%PDF-")) {
    throw new Error("Choose a valid PDF file.");
  }
  const fileSha256 = await sha256(bytes);
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += 8192) {
    parts.push(String.fromCharCode(...bytes.subarray(start, start + 8192)));
  }
  return { fileSha256, pdfBase64: btoa(parts.join("")) };
}

type Submission =
  | { state: "ready"; issue: DocumentIssue }
  | { state: "duplicate-document"; message: string }
  | { state: "review-required"; message: string }
  | {
      state:
        "missing" | "input-rejected" | "session-required" | "access-denied";
    };

export async function submitDocument(
  pending: PendingDocument,
  signal: AbortSignal,
  source?: string | { fileSha256: string },
  fetchIssue = fetch,
  mainnetReviewSha256?: string,
): Promise<Submission> {
  const { requestId, documentType, privateTitle, reference } = pending;
  const payload = source
    ? {
        requestId,
        documentType,
        ...(typeof source === "string" ? { pdfBase64: source } : source),
        ...(privateTitle && { privateTitle }),
        ...(mainnetReviewSha256 && { confirm: true, mainnetReviewSha256 }),
      }
    : { requestId };
  const response = await fetchIssue(documentApi, {
    body: JSON.stringify(payload),
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    method: "POST",
    signal: AbortSignal.any([signal, AbortSignal.timeout(65_000)]),
  });
  if (response.status === 401) return { state: "session-required" };
  if (response.status === 403) return { state: "access-denied" };
  if (response.status === 404 && !source) return { state: "missing" };
  if ([400, 413].includes(response.status) && source) {
    return { state: "input-rejected" };
  }
  if (response.status === 409) {
    const result = await response.json().catch(() => null);
    if (
      result?.code === "duplicate_document" &&
      typeof result.error === "string"
    )
      return { state: "duplicate-document", message: result.error };
    if (result?.code === "not_ready" && typeof result.error === "string") {
      return { state: "review-required", message: result.error };
    }
  }
  if (!response.ok) throw new Error("Document issuance outcome uncertain");

  const result = await response.json();
  const issue = readDocumentIssue(result);
  const expectedId = requestId.toLowerCase();
  const sameRequest = issue?.requestId.toLowerCase() === expectedId;
  const resumedFrom = result?.resumedFromRequestId;
  const resumedExisting = !sameRequest && resumedFrom === expectedId;
  if (
    !issue ||
    (sameRequest ? resumedFrom !== undefined : !resumedExisting) ||
    ((!resumedExisting || reference) && issue.documentType !== documentType) ||
    (reference && issue.reference !== reference) ||
    (!resumedExisting && source && issue.privateTitle !== privateTitle) ||
    (pending.issuerHeld &&
      (!issue.issuerHeld ||
        (pending.fileSha256 && issue.fileSha256 !== pending.fileSha256))) ||
    (typeof source === "object" &&
      (!issue.issuerHeld || issue.fileSha256 !== source.fileSha256)) ||
    response.status !== (issue.status === "issued" ? 200 : 202)
  ) {
    throw new Error("Invalid document issuance response");
  }
  return { state: "ready", issue };
}
