import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { degrees, PDFDocument, PDFName, PDFNumber } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextContent } from "pdfjs-dist/types/src/display/api";
import type { SigningVisibleField } from "../schemas/signing.ts";
import { parseDocuSignTemplate, reviewDocuSignTemplate } from "./model.ts";
import { getImportPdfPages } from "./pdf.ts";
import { rehearsalPdf } from "./trial-pdf.ts";

test("review uses the source PDF dimensions and refuses transformed coordinate spaces", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([500, 600]);
  assert.deepEqual(await getImportPdfPages(await doc.save()), [
    { widthPt: 500, heightPt: 600 },
  ]);
  page.setRotation(degrees(90));
  await assert.rejects(getImportPdfPages(await doc.save()), /rotated/);
  page.setRotation(degrees(0));
  page.setCropBox(7, 4, 480, 580);
  await assert.rejects(getImportPdfPages(await doc.save()), /cropped/);
  page.setCropBox(0, 0, 500, 600);
  page.node.set(PDFName.of("UserUnit"), PDFNumber.of(2));
  await assert.rejects(getImportPdfPages(await doc.save()), /scaled/);
  await assert.rejects(
    getImportPdfPages(new Uint8Array([1, 2, 3])),
    /Choose a PDF/,
  );
});

const standardFontDataUrl = fileURLToPath(
  new URL("../../../node_modules/pdfjs-dist/standard_fonts/", import.meta.url),
);

async function pdfText(pdf: File) {
  const loading = getDocument({
    data: new Uint8Array(await pdf.arrayBuffer()),
    standardFontDataUrl,
  });
  try {
    const opened = await loading.promise;
    const page = await opened.getPage(1);
    const content: TextContent = await page.getTextContent();
    return content.items
      .map((item) => ("str" in item ? item.str : ""))
      .join(" ");
  } finally {
    await loading.destroy();
  }
}

test("the Banksia rehearsal PDF contains all four answers and its practice watermark", async () => {
  const samplePath = new URL(
    "../../../public/samples/docusign-work-order.json",
    import.meta.url,
  );
  const template = parseDocuSignTemplate(await readFile(samplePath, "utf8"));
  assert.ok(template.document.base64);
  const bytes = Uint8Array.from(
    Buffer.from(template.document.base64, "base64"),
  );
  const original = new File([bytes], template.document.name, {
    type: "application/pdf",
  });
  const pages = await getImportPdfPages(bytes);
  const handover = template.tabs.find(
    (tab) => tab.label === "Handover initials",
  );
  assert.ok(handover);
  const review = reviewDocuSignTemplate(template, pages, {
    [handover.id]: {
      action: "place",
      page: 1,
      x: 0.12,
      y: 0.78,
      width: 0.12,
      height: 0.038,
    },
  });
  assert.ok(review.ready, JSON.stringify(review.issues));
  // The fixture has printed captions above these bands and signature rules below.
  for (const [label, captionEnd, rule] of [
    ["Technician signature", 505, 548],
    ["Client signature", 667, 717],
  ] as const) {
    const field = review.fields.find((field) => field.label === label);
    assert.ok(field);
    const height = pages[field.page - 1]!.heightPt;
    assert.ok(field.y * height > captionEnd, `${label} overlaps its caption`);
    assert.ok(
      (field.y + field.height) * height < rule,
      `${label} overlaps its rule`,
    );
  }
  const values = new Map([
    ["Circuit reference", "CKT-421"],
    ["Technician signature", "Riley Banks"],
    ["Handover initials", "AM"],
    ["Client signature", "Alex Moore"],
  ]);
  const fields: SigningVisibleField[] = review.fields.map((field, index) => {
    const value = values.get(field.label ?? "");
    assert.ok(value);
    return {
      ...field,
      id: `field-${index + 1}`,
      signerName:
        field.signerId === template.roles[0]?.id ? "Riley Banks" : "Alex Moore",
      submittedAt: 1,
      value,
      checked: null,
      imageDataUrl: null,
      inputMethod: field.type === "text" ? null : "typed",
    };
  });
  const rehearsal = await rehearsalPdf(original, fields);
  assert.equal(rehearsal.name, "Banksia lighting work order-rehearsal.pdf");
  const downloadedText = await pdfText(rehearsal);
  assert.match(downloadedText, /SIGNING REHEARSAL\s+\/\s+PRACTICE COPY/);
  for (const value of values.values())
    assert.ok(downloadedText.includes(value), value);
  assert.doesNotMatch(
    await pdfText(original),
    /SIGNING REHEARSAL|CKT-421|Riley Banks|Alex Moore/,
  );
});
