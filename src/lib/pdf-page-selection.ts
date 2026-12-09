// Which pages of a PDF go into a combined packet, in which order, written
// the way people write it on a print dialog: "1-3, 5". An empty selection
// means every page in its own order. Shared by the browser, which reads what
// the sender typed, and the server, which reads the description of the
// packet it is sent (pdf-packet-manifest.ts).

/** Longer than anyone types; keeps a hostile selection cheap to read. */
export const MAX_PAGE_SELECTION_LENGTH = 500;

export type PageSelectionResult =
  { ok: true; pages: number[] } | { message: string; ok: false };

function allPages(pageCount: number): number[] {
  return Array.from({ length: pageCount }, (_, index) => index + 1);
}

function pageLabel(pageCount: number): string {
  return pageCount === 1 ? "1 page" : `${String(pageCount)} pages`;
}

/**
 * Reads a selection such as "1-3, 5" or "4, 1-3" against a document of
 * `pageCount` pages. Pages come out in the order written; a range written
 * backwards ("5-3") runs backwards. A page may appear only once.
 */
export function parsePageSelection(
  text: string,
  pageCount: number,
): PageSelectionResult {
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    return { message: "This PDF has no pages to choose from.", ok: false };
  }

  if (text.length > MAX_PAGE_SELECTION_LENGTH) {
    return {
      message: "That page list is too long. Use ranges such as 1-20.",
      ok: false,
    };
  }

  const trimmed = text.trim();

  if (trimmed.length === 0 || /^all$/i.test(trimmed)) {
    return { ok: true, pages: allPages(pageCount) };
  }

  const pages: number[] = [];
  const seen = new Set<number>();

  for (const rawPart of trimmed.split(/[,;]/)) {
    const part = rawPart.trim();

    if (part.length === 0) {
      continue;
    }

    const match = /^(\d{1,6})(?:\s*[-–—]\s*(\d{1,6}))?$/.exec(part);

    if (!match) {
      return {
        message: `"${part}" is not a page or a range. Write pages like 1-3, 5.`,
        ok: false,
      };
    }

    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);

    for (const page of [start, end]) {
      if (page < 1 || page > pageCount) {
        return {
          message: `Page ${String(page)} is not in this PDF, which has ${pageLabel(pageCount)}.`,
          ok: false,
        };
      }
    }

    const step = end >= start ? 1 : -1;

    for (let page = start; ; page += step) {
      if (seen.has(page)) {
        return {
          message: `Page ${String(page)} is listed more than once.`,
          ok: false,
        };
      }

      seen.add(page);
      pages.push(page);

      if (page === end) {
        break;
      }
    }
  }

  if (pages.length === 0) {
    return { ok: true, pages: allPages(pageCount) };
  }

  return { ok: true, pages };
}

/** The shortest way to write a list of pages: [1, 2, 3, 5] is "1-3, 5". */
export function formatPageSelection(pages: readonly number[]): string {
  const parts: string[] = [];
  let index = 0;

  while (index < pages.length) {
    const start = pages[index]!;
    let end = start;
    let step = 0;

    if (index + 1 < pages.length) {
      const next = pages[index + 1]!;

      if (Math.abs(next - start) === 1) {
        step = next - start;
      }
    }

    let cursor = index;

    if (step !== 0) {
      while (
        cursor + 1 < pages.length &&
        pages[cursor + 1]! - pages[cursor]! === step
      ) {
        cursor += 1;
      }

      end = pages[cursor]!;
    }

    parts.push(
      start === end ? String(start) : `${String(start)}-${String(end)}`,
    );
    index = cursor + 1;
  }

  return parts.join(", ");
}

/** True when the selection is every page of the document, in its order. */
export function isEveryPageInOrder(
  pages: readonly number[],
  pageCount: number,
): boolean {
  return (
    pages.length === pageCount &&
    pages.every((page, index) => page === index + 1)
  );
}

/** "pages 4-6" or "page 4", for where a document sits in the packet. */
export function describePageSpan(firstPage: number, lastPage: number): string {
  return firstPage === lastPage
    ? `page ${String(firstPage)}`
    : `pages ${String(firstPage)}–${String(lastPage)}`;
}
