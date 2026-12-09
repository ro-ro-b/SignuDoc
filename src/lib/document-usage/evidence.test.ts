import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { checkQuoteTerms } from "./evidence.ts";

async function quote(...priceLines: string[]) {
  const document = await PDFDocument.create();
  const page = document.addPage([590, 842]);
  ["Quote FG-72", "Delivery guaranteed by 7 May 2027", ...priceLines].forEach(
    (line, i) => page.drawText(line, { x: 20, y: 800 - 20 * i, size: 11 }),
  );
  return Buffer.from(await document.save());
}
const terms = {
  deliveryDate: "2027-05-07",
  amountMinor: 11000,
  currency: "AUD" as const,
  includesGst: true,
  includesFreight: true,
};

test("a supplier revision must give the actual delivered amount and the selected tax and freight basis", async () => {
  const wrong = await quote(
    "Equipment unit price AUD 110.00",
    "Delivered total AUD 140.00 including GST and freight.",
  );
  await assert.rejects(
    checkQuoteTerms(wrong, "FG-72", terms),
    /delivered total/,
  );
  const unknown = await quote(
    "Unit price including freight AUD 90.00.",
    "Delivered total AUD 110.00 including GST.",
  );
  await assert.rejects(
    checkQuoteTerms(unknown, "FG-72", terms),
    /GST and freight treatment/,
  );
  const excludes = await quote(
    "Delivered total AUD 110.00 including GST but excluding freight.",
  );
  await assert.rejects(
    checkQuoteTerms(excludes, "FG-72", terms),
    /GST and freight treatment/,
  );
  await checkQuoteTerms(excludes, "FG-72", {
    ...terms,
    includesFreight: false,
  });
  const separate = await quote(
    "Delivered total AUD 110.00",
    "GST: included",
    "Freight: not included",
  );
  await checkQuoteTerms(separate, "FG-72", {
    ...terms,
    includesFreight: false,
  });
  const conflicting = await quote(
    "Delivered total AUD 110.00 including GST and freight.",
    "Freight: excluded",
  );
  await assert.rejects(
    checkQuoteTerms(conflicting, "FG-72", terms),
    /GST and freight treatment/,
  );
});
test("a signed review can substantiate an original quote, excluding incidental or other-supplier totals", async () => {
  const original = await quote("Net item price AUD 100.00");
  await assert.rejects(
    checkQuoteTerms(
      original,
      "FG-72",
      terms,
      "Delivered total AUD 150.00 including GST and freight. The alternate offer is AUD 110.00.",
    ),
    /unambiguous delivered total/,
  );
  await assert.rejects(
    checkQuoteTerms(
      original,
      "FG-72",
      terms,
      "Another supplier’s delivered total AUD 110.00 including GST and freight.",
    ),
    /attributed to another option/,
  );
  await assert.rejects(
    checkQuoteTerms(
      original,
      "FG-72",
      terms,
      "Delivered total AUD 110.00 including GST and freight. Another supplier’s delivered total AUD 100.00.",
    ),
    /unambiguous delivered total/,
  );
  await checkQuoteTerms(
    original,
    "FG-72",
    terms,
    "FG-72 delivered price is A$110.00 including freight and GST.",
  );
});
