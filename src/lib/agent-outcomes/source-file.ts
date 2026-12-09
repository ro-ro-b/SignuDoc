import {
  loadPdfJsModule,
  PDF_JS_STANDARD_FONT_DATA_URL,
} from "../pdfjs-client.ts";

const limit = 30000;
export async function readOutcomeSourceFile(
  file: File,
  loadPdf = loadPdfJsModule,
): Promise<{ name: string; content: string }> {
  if (!file.size || file.size > 8 * 1024 * 1024)
    throw new Error("Choose a nonempty source smaller than 8 MB.");
  if (!/\.(pdf|txt|md)$/i.test(file.name))
    throw new Error("Choose a PDF, plain text or Markdown file.");
  const bytes = await file.arrayBuffer();
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  const parts = ["Original file SHA-256: " + hash];
  if (/\.pdf$/i.test(file.name)) {
    const pdfjs = await loadPdf();
    const task = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      standardFontDataUrl: PDF_JS_STANDARD_FONT_DATA_URL,
      isEvalSupported: false,
    });
    try {
      const doc = await task.promise;
      if (doc.numPages > 100)
        throw new Error(
          "Choose a PDF of up to 100 pages, or paste the relevant passages.",
        );
      let nonempty = false;
      for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
        const page = await doc.getPage(pageNumber);
        const { items } = await page.getTextContent();
        const pageText = items
          .map((i: { str?: string; hasEOL?: boolean }) =>
            typeof i.str === "string" ? i.str + (i.hasEOL ? "\n" : " ") : "",
          )
          .join("")
          .trim();
        page.cleanup();
        if (pageText) nonempty = true;
        parts.push("[Page " + pageNumber + "]", pageText);
        if (parts.join("\n").length > limit)
          throw new Error(
            "This source exceeds 30,000 characters. Paste the relevant passages and include their page numbers.",
          );
      }
      if (!nonempty)
        throw new Error(
          "This PDF has no selectable text. Paste a transcription with page references.",
        );
    } finally {
      await task.destroy();
    }
  } else {
    const plain = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!plain.trim()) throw new Error("This source contains no text.");
    parts.push(plain);
  }
  const content = parts.join("\n");
  if (content.length > limit)
    throw new Error(
      "This source exceeds 30,000 characters. Paste the relevant passages and include their source.",
    );
  return { name: file.name.slice(0, 140), content };
}
