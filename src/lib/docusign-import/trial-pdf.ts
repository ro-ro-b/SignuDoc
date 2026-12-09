import { PDFDocument, rgb, StandardFonts, type PDFFont } from "pdf-lib";
import type { SigningVisibleField } from "../schemas/signing.ts";

// Use browser fonts when the PDF font cannot encode the entered text.
function markImage(text: string, signature: boolean) {
  const c = document.createElement("canvas");
  const font = signature ? "italic 48px Georgia, serif" : "42px sans-serif";
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("The browser could not draw the rehearsal copy.");
  ctx.font = font;
  c.width = Math.ceil(
    Math.min(4096, Math.max(10, ctx.measureText(text).width + 8)),
  );
  c.height = 64;
  ctx.font = font;
  ctx.fillStyle = "#19242e";
  ctx.fillText(text, 3, 49, c.width - 6);
  return c.toDataURL("image/png");
}

function fittedTextSize(
  font: PDFFont,
  value: string,
  width: number,
  height: number,
) {
  try {
    const unitWidth = font.widthOfTextAtSize(value, 1);
    return Math.min(width / unitWidth, height * 0.8, 32);
  } catch {
    return null;
  }
}

export async function rehearsalPdf(
  source: File,
  fields: SigningVisibleField[],
) {
  const doc = await PDFDocument.load(await source.arrayBuffer());
  const textFont = await doc.embedFont(StandardFonts.Helvetica);
  const signatureFont = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const inkColor = rgb(0.1, 0.14, 0.18);
  for (const field of fields) {
    const value = field.checked ? "X" : field.value;
    if (!value && !field.imageDataUrl) continue;
    const page = doc.getPage(field.page - 1);
    const x = field.x * page.getWidth();
    const top = (1 - field.y) * page.getHeight();
    const width = field.width * page.getWidth();
    const height = field.height * page.getHeight();
    const signature = field.type === "signature" || field.type === "initials";
    const font = signature ? signatureFont : textFont;

    const size =
      value && !field.imageDataUrl
        ? fittedTextSize(font, value, width, height)
        : null;
    if (value && size) {
      page.drawText(value, {
        color: inkColor,
        font,
        size,
        x,
        y: top - height / 2 - font.heightAtSize(size, { descender: false }) / 2,
      });
      continue;
    }

    const image = await doc.embedPng(
      field.imageDataUrl ?? markImage(value!, signature),
    );
    const fitted = image.scaleToFit(width, height);
    page.drawImage(image, {
      ...fitted,
      x,
      y: top - (height + fitted.height) / 2,
    });
  }
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const page of doc.getPages()) {
    page.drawRectangle({
      x: 0,
      y: 0,
      width: page.getWidth(),
      height: 16,
      color: rgb(0.13, 0.12, 0.21),
    });
    page.drawText("SIGNING REHEARSAL  /  PRACTICE COPY", {
      x: 8,
      y: 5,
      size: 7,
      font,
      color: rgb(1, 1, 1),
    });
  }
  doc.setSubject("Practice copy created in this browser");
  return new File(
    [new Uint8Array(await doc.save()).buffer],
    source.name.replace(/\.pdf$/i, "") + "-rehearsal.pdf",
    { type: "application/pdf" },
  );
}
