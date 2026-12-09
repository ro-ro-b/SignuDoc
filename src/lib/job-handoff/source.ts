import { createHash } from "node:crypto";

import type {
  TextItem,
  TextMarkedContent,
} from "pdfjs-dist/types/src/display/api";

import { quoteIdFromTitle } from "../dual-contracts/quote-version.ts";
import type { TenantEnvelopeRow } from "../dual-tenant/draft.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import { buildEnvelopeOriginalPdfKey } from "../services/storage-keys.ts";
import type { StorageService } from "../services/storage.ts";

export type QuoteSourcePage = { page: number; text: string };

const MAX_PAGES = 16;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_LENGTH = 22_000;

/** Preserve ordered source-page text and page numbers, without inferring scope. */
export async function readQuoteSourcePages(
  body: Uint8Array,
  quoteId: string | null,
): Promise<QuoteSourcePage[] | null> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({
    data: Uint8Array.from(body),
    isEvalSupported: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    disableFontFace: true,
    verbosity: 0,
  });
  try {
    const document = await task.promise;
    if (document.numPages > MAX_PAGES) return null;
    const pages: QuoteSourcePage[] = [];
    let textLength = 0;
    for (let page = 1; page <= document.numPages; page += 1) {
      const content = await (await document.getPage(page)).getTextContent();
      const items: (TextItem | TextMarkedContent)[] = content.items;
      const text = items
        .flatMap((item) =>
          "str" in item ? [item.str, ...(item.hasEOL ? ["\n"] : [])] : [],
        )
        .join("")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join("\n");
      // An unreadable page may have material work terms. Require review of
      // the complete source before it can drive an operational handoff.
      textLength += text.length;
      if (!text || textLength > MAX_TEXT_LENGTH) return null;
      pages.push({ page, text });
    }
    return !quoteId ||
      pages[0]?.text
        .split("\n")
        .some(
          (line) =>
            line.toUpperCase() === quoteId ||
            quoteIdFromTitle(line) === quoteId,
        )
      ? pages
      : null;
  } finally {
    await task.destroy();
  }
}

/** A reference and an amount alone do not identify the work. */
export function hasQuoteScope(pages: QuoteSourcePage[]): boolean {
  const lines = pages.flatMap(({ text }) => text.split("\n"));
  const heading =
    /^(?:scope(?: of work)?|work included|description(?: amount \([A-Z]{3}\))?)\s*(?::\s*(.*))?$/i;
  return lines.some((line, index) => {
    const match = heading.exec(line);
    const work = match && (match[1]?.trim() || lines[index + 1]);
    return Boolean(
      work &&
      /\p{L}/u.test(work) &&
      !/^(?:amount|(?:grand |quote )?total|notes|acceptance|signature)\b/i.test(
        work,
      ),
    );
  });
}

export type CommittedQuoteSource = Pick<
  TenantEnvelopeRow,
  "id" | "sourcePdfKey" | "sourcePdfHash" | "sourcePdfSizeBytes"
>;

export function ownsQuoteSource(
  workspaceId: string,
  envelope: CommittedQuoteSource,
) {
  return (
    envelope.sourcePdfKey ===
      buildEnvelopeOriginalPdfKey({
        envelopeId: envelope.id,
        userId: workspaceOwnerRef(workspaceId),
      }) &&
    /^[a-f0-9]{64}$/.test(envelope.sourcePdfHash) &&
    Number.isInteger(envelope.sourcePdfSizeBytes) &&
    envelope.sourcePdfSizeBytes >= 1 &&
    envelope.sourcePdfSizeBytes <= MAX_SOURCE_BYTES
  );
}

export async function readCommittedQuoteSource(
  storage: StorageService,
  workspaceId: string,
  envelope: CommittedQuoteSource,
  quoteId: string | null,
) {
  if (!ownsQuoteSource(workspaceId, envelope)) return null;
  try {
    const { body } = await storage.getObject(envelope.sourcePdfKey);
    if (
      body.byteLength !== envelope.sourcePdfSizeBytes ||
      createHash("sha256").update(body).digest("hex") !== envelope.sourcePdfHash
    )
      return null;
    return await readQuoteSourcePages(body, quoteId);
  } catch {
    return null;
  }
}

function normalizedReferenceText(text: string) {
  return text
    .normalize("NFKC")
    .toUpperCase()
    .replace(/\s*[\p{Pd}−]\s*/gu, "-")
    .replace(/\s+/gu, " ")
    .trim();
}

const STANDARD_REFERENCE_STEM = "(?:QS|QT|QTE|QUOTE)-[0-9]+";
const standardReference = new RegExp(`^${STANDARD_REFERENCE_STEM}$`);
const referenceBoundary = "[^\\p{L}\\p{N}]";

function referenceMatcher(stem: string, flags = "u") {
  return new RegExp(
    `(?:^|${referenceBoundary})(${stem})(?=$|${referenceBoundary})`,
    flags,
  );
}

function allReferenceText(pages: QuoteSourcePage[]) {
  return normalizedReferenceText(pages.map(({ text }) => text).join("\n"));
}

/** Standard numbers have enumerable stems; workspace custom references do not. */
export function standardPrintedQuoteReference(reference: string) {
  const normalized = normalizedReferenceText(reference);
  return standardReference.test(normalized) ? normalized : null;
}

/** Check a printed reference across all readable pages. */
export function includesPrintedQuoteReference(
  pages: QuoteSourcePage[],
  reference: string,
) {
  const escaped = normalizedReferenceText(reference).replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&",
  );
  return referenceMatcher(escaped).test(allReferenceText(pages));
}

/** Retain only an unambiguous standard reference, or verified absence of one. */
export function archivedQuoteIdentity(
  title: string,
  pages: QuoteSourcePage[] | null,
) {
  const unknown = { recorded: false, quoteReference: null };
  if (!pages?.length) return unknown;

  const declared = quoteIdFromTitle(title);
  const declaredStandard = declared && standardPrintedQuoteReference(declared);
  const printed = new Set(
    Array.from(
      allReferenceText(pages).matchAll(
        referenceMatcher(STANDARD_REFERENCE_STEM, "gu"),
      ),
      (match) => match[1],
    ),
  );
  if (printed.size > 1 || (declaredStandard && !printed.has(declaredStandard)))
    return unknown;
  return {
    recorded: true,
    quoteReference: printed.values().next().value ?? null,
  };
}
