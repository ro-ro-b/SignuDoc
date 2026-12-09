import { PDFDocument, PDFName, PDFNumber } from "pdf-lib";
import { looksLikePdf, maybeContainsXfa } from "../pdf-import-rules.ts";

export const MAX_IMPORT_BYTES = 4 * 1024 * 1024;

export async function getImportPdfPages(bytes: Uint8Array) {
  if (
    !bytes.length ||
    bytes.length > MAX_IMPORT_BYTES ||
    !looksLikePdf(bytes)
  ) {
    throw new Error("Choose a PDF within the 4 MB import limit.");
  }
  if (maybeContainsXfa(bytes)) {
    throw new Error("Flatten the XFA form and export the template again.");
  }
  let pdf: PDFDocument;
  try {
    pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch {
    throw new Error("Choose a readable PDF without password protection.");
  }
  if (!pdf.getPageCount()) throw new Error("The template PDF has no pages.");
  return pdf.getPages().map((page, i) => {
    const media = page.getMediaBox(),
      crop = page.getCropBox();
    const unit = pdf.context.lookup(
      page.node.getInheritableAttribute(PDFName.of("UserUnit")),
    );
    if (
      page.getRotation().angle % 360 !== 0 ||
      (unit !== undefined &&
        (!(unit instanceof PDFNumber) || unit.asNumber() !== 1)) ||
      media.x !== 0 ||
      media.y !== 0 ||
      crop.x !== 0 ||
      crop.y !== 0 ||
      crop.width !== media.width ||
      crop.height !== media.height ||
      !Number.isFinite(media.width) ||
      !Number.isFinite(media.height) ||
      media.width <= 0 ||
      media.height <= 0
    ) {
      throw new Error(
        `Page ${i + 1} has a rotated, cropped or scaled coordinate system. Export a standard PDF and update its template positions before importing.`,
      );
    }
    return { widthPt: media.width, heightPt: media.height };
  });
}
