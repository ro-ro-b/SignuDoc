import {
  loadPdfJsModule,
  PDF_JS_STANDARD_FONT_DATA_URL,
} from "../pdfjs-client.ts";

const maxExcerptLength = 320;

export function canExcerptDelivery(filename: string) {
  return /\.(pdf|txt|md)$/i.test(filename);
}

// Skip cover labels if the file contains a paragraph of prose. Keep its wording
// and order intact, including qualifications. The UI identifies it as an excerpt.
function firstPassage(paragraphs: string[]) {
  const passages = paragraphs
    .map((part) => part.replace(/\s+/gu, " ").trim())
    .filter(Boolean);
  const passage =
    passages.find((part) => /[.!?。！？](?:\s|$)/u.test(part)) ?? passages[0];
  if (!passage) return null;
  if (passage.length <= maxExcerptLength) return passage;
  return (
    passage
      .slice(0, maxExcerptLength)
      .replace(/\s+\S*$/u, "")
      .trimEnd() + "…"
  );
}

export async function acceptedFileExcerpt(
  filename: string,
  bytes: Uint8Array<ArrayBuffer>,
  loadPdf = loadPdfJsModule,
): Promise<string | null> {
  if (!canExcerptDelivery(filename)) return null;
  if (!/\.pdf$/i.test(filename)) {
    // Binary or incorrectly named files keep the normal open/download action.
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (/\p{Cc}/u.test(text.replace(/[\r\n\t]/gu, ""))) return null;
    return firstPassage(text.trim().split(/\r?\n\s*\r?\n/u));
  }
  const pdf = await loadPdf();
  const task = pdf.getDocument({
    data: bytes.slice(),
    standardFontDataUrl: PDF_JS_STANDARD_FONT_DATA_URL,
    isEvalSupported: false,
  });
  try {
    const page = await (await task.promise).getPage(1);
    const { items } = await page.getTextContent();
    const paragraphs = [""];
    let read = 0;
    let previousY: number | undefined;
    for (const item of items) {
      if (typeof item.str !== "string") continue;
      if (item.str === "" && item.hasEOL) {
        if (paragraphs.at(-1)) paragraphs.push("");
        continue;
      }
      const y = item.transform[5];
      if (
        previousY !== undefined &&
        Math.abs(y - previousY) > Math.abs(item.height) * 1.65 &&
        paragraphs.at(-1)
      ) {
        paragraphs.push("");
      }
      previousY = y;
      paragraphs[paragraphs.length - 1] += item.str + (item.hasEOL ? " " : "");
      read += item.str.length;
      if (read >= 1600) break;
    }
    return firstPassage(paragraphs);
  } finally {
    // A worker shutdown should not discard text already read from the page.
    await task.destroy().catch(() => {});
  }
}
