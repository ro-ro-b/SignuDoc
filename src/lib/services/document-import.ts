import { createHash } from "node:crypto";

import { PDFDocument } from "pdf-lib";

import {
  findImportRequestProblem,
  getPdfImportErrorMessage,
  isPasswordException,
  looksLikePdf,
  maybeContainsEncrypt,
  maybeContainsXfa,
  pdfImportFailureCodes,
  type PdfImportFailureCode,
} from "../pdf-import-rules.ts";
import type { EnvelopePageRecord } from "../schemas/envelope.ts";
import { MAX_UPLOAD_SIZE_BYTES } from "../types/domain.ts";

// The rules themselves live in pdf-import-rules.ts, where the browser's
// packet composer applies the same ones to each file it combines.
export {
  getPdfImportErrorMessage,
  pdfImportFailureCodes,
  type PdfImportFailureCode,
};

export type PdfImportError = {
  code: PdfImportFailureCode;
  message: string;
};

export type ImportedPdfPage = Pick<
  EnvelopePageRecord,
  "heightPt" | "pageNumber" | "widthPt"
>;

export type ImportedPdfDocument = {
  encrypted: boolean;
  filename: string;
  pageCount: number;
  pages: ImportedPdfPage[];
  pureXfa: boolean;
  sizeBytes: number;
  sourceHash: string;
};

type ImportPdfDocumentInput = {
  body: Uint8Array;
  contentType?: string | null;
  filename: string;
  maxSizeBytes?: number;
};

export class DocumentImportError extends Error {
  code: PdfImportFailureCode;

  constructor(
    code: PdfImportFailureCode,
    message = getPdfImportErrorMessage(code),
  ) {
    super(message);
    this.code = code;
    this.name = "DocumentImportError";
  }
}

export const DEFAULT_DOCUMENT_IMPORT_LIMITS = {
  maxSizeBytes: MAX_UPLOAD_SIZE_BYTES,
};

function assertImportRequest(input: {
  contentType?: string | null;
  filename: string;
  maxSizeBytes: number;
  sizeBytes: number;
}): void {
  const problem = findImportRequestProblem(input);

  if (problem) {
    throw new DocumentImportError(problem);
  }
}

async function parsePdfDocument(
  body: Uint8Array,
): Promise<{ pages: ImportedPdfPage[]; pureXfa: boolean }> {
  const document = await PDFDocument.load(body, {
    ignoreEncryption: false,
  });

  const pages = document.getPages().map((page, index) => ({
    heightPt: page.getHeight(),
    pageNumber: index + 1,
    widthPt: page.getWidth(),
  }));

  return {
    pages,
    pureXfa: false,
  };
}

function hashDocument(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

export async function importPdfDocument({
  body,
  contentType,
  filename,
  maxSizeBytes = DEFAULT_DOCUMENT_IMPORT_LIMITS.maxSizeBytes,
}: ImportPdfDocumentInput): Promise<ImportedPdfDocument> {
  const normalizedFilename = filename.trim() || "document.pdf";
  const sizeBytes = body.length;

  assertImportRequest({
    contentType,
    filename: normalizedFilename,
    maxSizeBytes,
    sizeBytes,
  });

  if (!looksLikePdf(body)) {
    throw new DocumentImportError("invalid_type");
  }

  const containsEncrypt = maybeContainsEncrypt(body);
  const containsXfa = maybeContainsXfa(body);
  const sourceHash = hashDocument(body);

  if (containsEncrypt) {
    throw new DocumentImportError("encrypted_pdf");
  }

  try {
    const { pages, pureXfa } = await parsePdfDocument(body.slice());

    if (pureXfa || containsXfa) {
      throw new DocumentImportError("unsupported_variant");
    }

    return {
      encrypted: false,
      filename: normalizedFilename,
      pageCount: pages.length,
      pages,
      pureXfa,
      sizeBytes,
      sourceHash,
    };
  } catch (error) {
    if (error instanceof DocumentImportError) {
      throw error;
    }

    if (isPasswordException(error) || containsXfa) {
      if (isPasswordException(error)) {
        throw new DocumentImportError("encrypted_pdf");
      }

      throw new DocumentImportError("unsupported_variant");
    }

    throw new DocumentImportError("unreadable_pdf");
  }
}
