import { z } from "zod";

import {
  describePageSpan,
  formatPageSelection,
  isEveryPageInOrder,
  MAX_PAGE_SELECTION_LENGTH,
  parsePageSelection,
} from "./pdf-page-selection.ts";
import { cleanPacketText } from "./pdf-packet-text.ts";
import { MAX_PACKET_DOCUMENTS } from "./types/domain.ts";

export { cleanPacketText };

// A packet is several PDFs the sender combined, in their browser, into the
// one PDF an envelope is made from (see pdf-packet.ts). The browser sends a
// description of it with the upload: which files, which of their pages, in
// which order. The server checks that description against the PDF it
// actually received, works out for itself where each document sits in it,
// and keeps the result in the envelope's audit trail, where the timeline and
// the certificate read it.
//
// Nothing in the description is trusted for anything else. The file names
// and fingerprints are what the sender's browser reported; the certificate
// says so.

/** The version of the description, so a later shape can be told apart. */
export const PDF_PACKET_MANIFEST_VERSION = 1;

const packetTextSchema = (maxLength: number) =>
  z
    .string()
    .max(maxLength * 4)
    .transform(cleanPacketText)
    .pipe(z.string().min(1).max(maxLength));

export const pdfPacketDocumentSchema = z.object({
  /** What the sender called it: "Agreement", "Appendix A". */
  name: packetTextSchema(120),
  /** The file it came from, as the browser named it. */
  filename: packetTextSchema(255),
  /** SHA-256 of that whole file, worked out in the browser, if it could. */
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  sourcePageCount: z.number().int().positive().max(1_000_000),
  /** The pages taken from it, in order, as in "1-3, 5". */
  pages: z.string().trim().min(1).max(MAX_PAGE_SELECTION_LENGTH),
});

export const pdfPacketManifestSchema = z.object({
  version: z.literal(PDF_PACKET_MANIFEST_VERSION),
  documents: z.array(pdfPacketDocumentSchema).min(1).max(MAX_PACKET_DOCUMENTS),
});

export type PdfPacketManifest = z.infer<typeof pdfPacketManifestSchema>;
export type PdfPacketManifestInput = z.input<typeof pdfPacketManifestSchema>;

export class PdfPacketManifestError extends Error {
  readonly statusCode = 400;

  constructor(
    message = "The description of the combined PDF does not match the file. Combine the documents again and retry.",
  ) {
    super(message);
    this.name = "PdfPacketManifestError";
  }
}

export type ResolvedPdfPacketDocument = {
  filename: string;
  /** Where it starts and ends in the combined PDF, counting from 1. */
  firstPage: number;
  lastPage: number;
  name: string;
  pageCount: number;
  /** The pages taken from the source file, written as "1-3, 5". */
  pages: string;
  sha256: string | null;
  sourcePageCount: number;
};

export type ResolvedPdfPacket = {
  documents: ResolvedPdfPacketDocument[];
  pageCount: number;
};

/**
 * Checks a packet's description against the combined PDF the server read,
 * and works out where each document sits in it. Throws
 * PdfPacketManifestError when the two disagree.
 */
export function resolvePdfPacketManifest(
  input: unknown,
  combinedPageCount: number,
): ResolvedPdfPacket {
  const parsed = pdfPacketManifestSchema.safeParse(input);

  if (!parsed.success) {
    throw new PdfPacketManifestError(
      "The description of the combined PDF could not be read. Combine the documents again and retry.",
    );
  }

  const documents: ResolvedPdfPacketDocument[] = [];
  let nextPage = 1;

  for (const document of parsed.data.documents) {
    const selection = parsePageSelection(
      document.pages,
      document.sourcePageCount,
    );

    if (!selection.ok) {
      throw new PdfPacketManifestError();
    }

    const pageCount = selection.pages.length;
    const firstPage = nextPage;
    const lastPage = firstPage + pageCount - 1;

    documents.push({
      filename: document.filename,
      firstPage,
      lastPage,
      name: document.name,
      pageCount,
      pages: formatPageSelection(selection.pages),
      sha256: document.sha256,
      sourcePageCount: document.sourcePageCount,
    });
    nextPage = lastPage + 1;
  }

  if (nextPage - 1 !== combinedPageCount) {
    throw new PdfPacketManifestError();
  }

  return { documents, pageCount: combinedPageCount };
}

/** What goes into the "created" audit event's metadata. */
export function buildPdfPacketAuditMetadata(packet: ResolvedPdfPacket) {
  return {
    // Combined in the sender's browser; the server checked the page counts.
    assembledIn: "sender_browser",
    documents: packet.documents.map((document) => ({
      filename: document.filename,
      firstPage: document.firstPage,
      lastPage: document.lastPage,
      name: document.name,
      pageCount: document.pageCount,
      pages: document.pages,
      sha256: document.sha256,
      sourcePageCount: document.sourcePageCount,
    })),
    pageCount: packet.pageCount,
    version: PDF_PACKET_MANIFEST_VERSION,
  };
}

function readPositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? cleanPacketText(value)
    : null;
}

/**
 * The packet recorded on an audit event, or null when the event has none.
 * Reads defensively: it is shown on pages and certificates, never trusted.
 */
export function readPdfPacketAuditMetadata(
  metadata: Record<string, unknown> | null | undefined,
): ResolvedPdfPacket | null {
  const packet = metadata?.packet;

  if (!packet || typeof packet !== "object" || Array.isArray(packet)) {
    return null;
  }

  const { documents, pageCount } = packet as {
    documents?: unknown;
    pageCount?: unknown;
  };
  const totalPages = readPositiveInteger(pageCount);

  if (!Array.isArray(documents) || documents.length === 0 || !totalPages) {
    return null;
  }

  const resolved: ResolvedPdfPacketDocument[] = [];

  for (const entry of documents.slice(0, MAX_PACKET_DOCUMENTS)) {
    if (!entry || typeof entry !== "object") {
      return null;
    }

    const record = entry as Record<string, unknown>;
    const name = readText(record.name);
    const filename = readText(record.filename);
    const firstPage = readPositiveInteger(record.firstPage);
    const lastPage = readPositiveInteger(record.lastPage);
    const pageCount = readPositiveInteger(record.pageCount);
    const sourcePageCount = readPositiveInteger(record.sourcePageCount);
    const pages = readText(record.pages);

    if (
      !name ||
      !filename ||
      !firstPage ||
      !lastPage ||
      !pageCount ||
      !sourcePageCount ||
      !pages ||
      lastPage < firstPage
    ) {
      return null;
    }

    resolved.push({
      filename,
      firstPage,
      lastPage,
      name,
      pageCount,
      pages,
      sha256:
        typeof record.sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(record.sha256)
          ? record.sha256
          : null,
      sourcePageCount,
    });
  }

  return { documents: resolved, pageCount: totalPages };
}

function documentCountLabel(count: number): string {
  return count === 1 ? "1 PDF" : `${String(count)} PDFs`;
}

/** One line for the envelope's timeline. */
export function describePdfPacketForTimeline(
  packet: ResolvedPdfPacket,
): string {
  const parts = packet.documents.map(
    (document) =>
      `${document.name} (${describePageSpan(document.firstPage, document.lastPage)})`,
  );

  return packet.documents.length === 1
    ? `Envelope created from selected pages of one PDF: ${parts.join("")}`
    : `Envelope created from ${documentCountLabel(packet.documents.length)} combined into one document: ${parts.join(", ")}`;
}

/** Lines for the certificate, under the "created" event. */
export function describePdfPacketEvidence(packet: ResolvedPdfPacket): string[] {
  const lines = [
    `combined in the sender's browser from ${documentCountLabel(packet.documents.length)} into the one source PDF above (${String(packet.pageCount)} pages); every signer saw every page`,
  ];

  packet.documents.forEach((document, index) => {
    const selection = parsePageSelection(
      document.pages,
      document.sourcePageCount,
    );
    const taken =
      selection.ok &&
      isEveryPageInOrder(selection.pages, document.sourcePageCount)
        ? document.sourcePageCount === 1
          ? "its only page"
          : `all ${String(document.sourcePageCount)} pages`
        : `pages ${document.pages} of ${String(document.sourcePageCount)}`;

    lines.push(
      `${String(index + 1)}. ${document.name}: ${describePageSpan(document.firstPage, document.lastPage)}, from ${document.filename} (${taken}${
        document.sha256
          ? `; file SHA-256 ${document.sha256} as reported by the browser`
          : ""
      })`,
    );
  });

  return lines;
}
