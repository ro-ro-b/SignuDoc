import { PDFDocument, PDFName, PageSizes, StandardFonts, rgb } from "pdf-lib";
import type { PDFFont } from "pdf-lib";

import { latin1 } from "../../../public/verify/dual/lib/bytes.js";
import { sampleQuote } from "./terms.ts";

const left = 54;
const right = PageSizes.A4[0] - left;
const ink = rgb(0.11, 0.16, 0.16);
const muted = rgb(0.31, 0.37, 0.36);
const line = rgb(0.8, 0.82, 0.79);

/** A fixed-width content stream lets the sample change the two printed prices
 * after signing while preserving the PDF's page structure and embedded seal. */
function priceStream(regular: PDFFont, bold: PDFFont, altered: boolean) {
  function price(text: string, font: PDFFont, size: number, y: number) {
    const x = (right - font.widthOfTextAtSize(text, size)).toFixed(2);
    const resource = font === bold ? "/QuoteBold" : "/QuoteRegular";
    return `BT ${resource} ${size} Tf ${x} ${y} Td (${text}) Tj ET`.padEnd(68);
  }

  return [
    "q 0.11 0.16 0.16 rg",
    ...sampleQuote.items.map((item, i) =>
      price(
        altered ? item.alteredAmount : item.amount,
        regular,
        13,
        472 - i * 45,
      ),
    ),
    price(
      altered ? sampleQuote.alteredTotal : sampleQuote.total,
      bold,
      23,
      359,
    ),
    "Q",
  ].join("\n");
}

export async function createQuote(signatureDataUrl: string, signedAt: Date) {
  if (!signatureDataUrl.startsWith("data:image/png;base64,iVBORw0KGgo")) {
    throw new Error("A PNG signature is required for the sample quote.");
  }

  const doc = await PDFDocument.create();
  doc.setAuthor(sampleQuote.sender);
  doc.setTitle(
    `${sampleQuote.sender} | ${sampleQuote.title} ${sampleQuote.reference}`,
  );
  doc.setSubject(
    `Fictional SignuDoc sample quote for ${sampleQuote.recipient}`,
  );
  doc.setCreator("SignuDoc");
  doc.setProducer("SignuDoc");
  doc.setCreationDate(signedAt);
  doc.setModificationDate(signedAt);

  const page = doc.addPage(PageSizes.A4);
  const [regular, bold, serif, signature] = await Promise.all([
    doc.embedFont(StandardFonts.Helvetica),
    doc.embedFont(StandardFonts.HelveticaBold),
    doc.embedFont(StandardFonts.TimesRoman),
    doc.embedPng(signatureDataUrl),
  ]);

  function text(
    value: string,
    x: number,
    y: number,
    size: number,
    font = regular,
    color = ink,
  ) {
    page.drawText(value, { x, y, size, font, color });
  }
  function rightText(
    value: string,
    y: number,
    size: number,
    font = regular,
    color = ink,
  ) {
    text(
      value,
      right - font.widthOfTextAtSize(value, size),
      y,
      size,
      font,
      color,
    );
  }
  function rule(y: number, color = line, thickness = 0.65) {
    page.drawLine({
      start: { x: left, y },
      end: { x: right, y },
      color,
      thickness,
    });
  }

  text(sampleQuote.sender, left, 767, 18, bold);
  rightText(sampleQuote.reference, 769, 12, bold);
  rule(743, ink, 1);

  text(sampleQuote.title, left, 661, 45, serif);
  text("Prepared for", left, 609, 10, regular, muted);
  text(sampleQuote.recipient, left, 581, 22, regular);

  text("Description", left, 514, 10, bold, muted);
  rightText("Amount (AUD)", 514, 10, bold, muted);
  rule(503);
  text(sampleQuote.items[0].label, left, 472, 13);
  rule(453);
  text(sampleQuote.items[1].label, left, 427, 13);
  rule(405, ink, 1);
  text("Total", left, 361, 18, bold);

  text(`Accepted for ${sampleQuote.recipient}`, left, 265, 13, bold);
  const dimensions = signature.scaleToFit(240, 66);
  page.drawImage(signature, {
    x: left,
    y: 172 + (66 - dimensions.height) / 2,
    ...dimensions,
  });
  page.drawLine({
    start: { x: left, y: 167 },
    end: { x: left + 248, y: 167 },
    color: line,
    thickness: 0.65,
  });
  const date = new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(signedAt);
  text(`Signed ${date}`, left, 148, 10, regular, muted);

  rule(86);
  text("Fictional sample quote", left, 65, 9, regular, muted);
  rightText("Signed on this device with SignuDoc", 65, 9, regular, muted);

  page.node.setFontDictionary(PDFName.of("QuoteRegular"), regular.ref);
  page.node.setFontDictionary(PDFName.of("QuoteBold"), bold.ref);
  const prices = priceStream(regular, bold, false);
  const changedPrices = priceStream(regular, bold, true);
  page.node.addContentStream(doc.context.register(doc.context.stream(prices)));

  function alteredCopy(signed: Uint8Array): Uint8Array<ArrayBuffer> {
    const offset = latin1(signed).indexOf(prices);
    if (offset < 0 || prices.length !== changedPrices.length) {
      throw new Error(
        "The sample quote's printed amounts could not be located.",
      );
    }
    const copy = signed.slice();
    copy.set(new TextEncoder().encode(changedPrices), offset);
    return copy;
  }

  return { doc, alteredCopy };
}
