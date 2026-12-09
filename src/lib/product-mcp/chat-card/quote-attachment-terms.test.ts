import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { readAttachedQuoteTerms } from "./quote-attachment-terms.ts";

async function quote(...lines: string[]) {
  const document = await PDFDocument.create();
  const page = document.addPage([590, 842]);
  lines.forEach((line, index) =>
    page.drawText(line, { x: 20, y: 800 - 20 * index, size: 11 }),
  );
  return Buffer.from(await document.save());
}

test("uses the printed commitment and delivered price basis, ignoring issue dates, cutoffs and earlier guarantees", async () => {
  const pdf = await quote(
    "CT-241 / Revision 2 / 3 December 2026",
    "Mandatory Sydney freight AUD 360.00 excluding GST.",
    "Delivered total AUD 8,580.00 including GST and freight.",
    "Guaranteed delivery by 21 December 2026 if the order is received by 8 December 2026.",
    "Revision 2 replaces the 17 December 2026 delivery guarantee in revision 1.",
  );
  assert.deepEqual(await readAttachedQuoteTerms(pdf, "CT-241"), {
    amountMinor: 858000,
    currency: "AUD",
    deliveryDate: "2026-12-21",
    includesGst: true,
    includesFreight: true,
  });
  const otherPdf = await quote(
    "Quote reference: FG-72 / Revision 3",
    "Delivery date: Monday, 10 May 2027",
    "Delivered total A$120.00 excluding GST and freight.",
  );
  await assert.rejects(
    readAttachedQuoteTerms(otherPdf, "CT-241"),
    /same quote reference/,
  );
  assert.deepEqual(await readAttachedQuoteTerms(otherPdf, "FG-72"), {
    amountMinor: 12000,
    currency: "AUD",
    deliveryDate: "2027-05-10",
    includesGst: false,
    includesFreight: false,
  });
});

test("rejects ambiguous commitments, lookalike references, prices and unclear GST or freight", async () => {
  const total = "Delivered total AUD 99.00 including GST and freight.";
  const delivery = "Guaranteed delivery by 7 May 2027";
  const compare = async (...lines: string[]) =>
    readAttachedQuoteTerms(await quote(...lines), "FG-72");
  await assert.rejects(
    compare("FG-72-A", total, delivery),
    /same quote reference/,
  );
  await assert.rejects(
    compare("FG-72", total, delivery, "Delivery date: 8 May 2027"),
    /one clear delivery date/,
  );
  await assert.rejects(
    compare("FG-72", total, `${delivery} or Monday 10 May 2027`),
    /one clear delivery date/,
  );
  await assert.rejects(
    compare("FG-72", total, "Issued on 7 May 2027"),
    /one clear delivery date/,
  );
  await assert.rejects(
    compare("FG-72", total, "Guaranteed delivery by 31 February 2027"),
    /valid quote terms/,
  );
  await assert.rejects(
    compare(
      "FG-72",
      total,
      delivery,
      "Delivered total AUD 79.00 including GST and freight.",
    ),
    /one clear delivered total/,
  );
  await assert.rejects(
    compare("FG-72", total, delivery, "Grand total EUR 91.00"),
    /one clear delivered total/,
  );
  await assert.rejects(
    compare("FG-72", total, delivery, "GST: excluded"),
    /GST and freight treatment/,
  );
});
