import { MAX_UPLOAD_SIZE_BYTES } from "./types/domain.ts";

// The rules a PDF must pass before it can become an envelope's document.
// The server applies them to every upload (services/document-import.ts),
// and the browser applies the same ones to each file a sender combines into
// one PDF (pdf-packet.ts), so combining can never be a way around them.
// Nothing here touches Node or the DOM, so both sides can use it.

export const PDF_MAGIC_HEADER = "%PDF-";

/** How far into a file the quick scans for /Encrypt and /XFA look. */
export const PDF_QUICK_SCAN_BYTES = 512 * 1024;

/** "20 MB", from the configured limit rather than a second copy of it. */
export function formatUploadLimit(bytes: number = MAX_UPLOAD_SIZE_BYTES) {
  const megabytes = bytes / (1024 * 1024);

  if (megabytes < 1) {
    return `${String(Math.max(1, Math.round(bytes / 1024)))} KB`;
  }

  return Number.isInteger(megabytes)
    ? `${String(megabytes)} MB`
    : `${megabytes.toFixed(1)} MB`;
}

const PDF_IMPORT_ERROR_MESSAGES = {
  encrypted_pdf:
    "This PDF is password-protected or encrypted. Please upload an unlocked PDF.",
  invalid_type: "Only PDF files are supported. Please upload a valid PDF.",
  too_large: `This file exceeds the ${formatUploadLimit()} limit.`,
  unreadable_pdf: "We couldn't read this PDF. Please upload a valid file.",
  unsupported_variant:
    "This PDF uses an unsupported format. Please export it as a standard PDF.",
  upload_failed: "Upload failed. Please try again.",
} as const;

export const pdfImportFailureCodes = [
  "encrypted_pdf",
  "invalid_type",
  "too_large",
  "unreadable_pdf",
  "unsupported_variant",
  "upload_failed",
] as const;

export type PdfImportFailureCode = (typeof pdfImportFailureCodes)[number];

export function getPdfImportErrorMessage(code: PdfImportFailureCode): string {
  return PDF_IMPORT_ERROR_MESSAGES[code];
}

/**
 * The checks that need only a file's name, declared type and size. Returns
 * what is wrong, or null when nothing is.
 */
export function findImportRequestProblem(input: {
  contentType?: string | null;
  filename: string;
  maxSizeBytes?: number;
  sizeBytes: number;
}): PdfImportFailureCode | null {
  if (!input.filename.trim().toLowerCase().endsWith(".pdf")) {
    return "invalid_type";
  }

  const normalizedContentType = input.contentType?.trim().toLowerCase() ?? "";

  if (
    normalizedContentType.length > 0 &&
    normalizedContentType !== "application/pdf"
  ) {
    return "invalid_type";
  }

  if (input.sizeBytes > (input.maxSizeBytes ?? MAX_UPLOAD_SIZE_BYTES)) {
    return "too_large";
  }

  return null;
}

export function looksLikePdf(body: Uint8Array): boolean {
  if (body.length < PDF_MAGIC_HEADER.length) {
    return false;
  }

  const header = new TextDecoder("latin1").decode(
    body.subarray(0, PDF_MAGIC_HEADER.length),
  );

  return header === PDF_MAGIC_HEADER;
}

function quickScanPrefix(body: Uint8Array): string {
  return new TextDecoder("latin1").decode(
    body.subarray(0, Math.min(body.length, PDF_QUICK_SCAN_BYTES)),
  );
}

export function maybeContainsXfa(body: Uint8Array): boolean {
  return quickScanPrefix(body).includes("/XFA");
}

export function maybeContainsEncrypt(body: Uint8Array): boolean {
  return quickScanPrefix(body).includes("/Encrypt");
}

export function isPasswordException(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const normalizedMessage = error.message.trim().toLowerCase();

  return (
    error.name === "PasswordException" ||
    normalizedMessage.includes("password") ||
    normalizedMessage.includes("encrypted")
  );
}
