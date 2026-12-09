import assert from "node:assert/strict";
import test from "node:test";

import { PDFDocument } from "pdf-lib";

import { buildQuotePdf, formatAud, parseAudCents } from "./quote-pdf.ts";

test("quote amounts are exact AUD cents without floating-point rounding", () => {
  assert.equal(parseAudCents("0"), 0);
  assert.equal(parseAudCents("1250"), 125_000);
  assert.equal(parseAudCents("1250.5"), 125_050);
  assert.equal(formatAud(125_000), "A$1,250.00");
  assert.throws(() => parseAudCents("$1,250.00"), /currency symbol/);
  assert.throws(() => parseAudCents("10000000.00"), /9,999,999.99/);
});

test("quote items reject an overflowing total", async () => {
  await assert.rejects(
    buildQuotePdf({
      reference: "QS-1048",
      seller: "Wattle Studio",
      customer: "Banksia Goods",
      items: Array.from({ length: 11 }, () => ({
        description: "Item",
        amount: "9999999.99",
      })),
    }),
    /99,999,999.99/,
  );
});

test("a quote PDF reserves a final page for the standard signature field", async () => {
  const quote = await buildQuotePdf({
    reference: "Q-1048",
    seller: "Wattle Studio",
    customer: "Banksia Goods",
    items: [{ description: "Brand identity concepts", amount: "1250.00" }],
  });
  const loaded = await PDFDocument.load(quote.pdf);
  assert.equal(loaded.getPageCount(), 2);
  assert.equal(quote.title, "Quote Q-1048 · Banksia Goods");
  assert.equal(quote.total, "A$1,250.00");
});
