import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { acceptedFileExcerpt } from "./file-excerpt.ts";

test("older files get an attributable excerpt without executing markup", async () => {
  const plain = new TextEncoder().encode(
    "Room capacity\n\n48 people. An accessible configuration seats 42.",
  );
  assert.equal(
    await acceptedFileExcerpt("survey.md", plain),
    "48 people. An accessible configuration seats 42.",
  );
  assert.equal(await acceptedFileExcerpt("survey.html", plain), null);
  assert.equal(await acceptedFileExcerpt("empty.txt", new Uint8Array()), null);
  assert.equal(
    await acceptedFileExcerpt("binary.txt", Uint8Array.of(0, 1)),
    null,
  );
});

test("the excerpt comes from the first page of the actual delivered PDF", async () => {
  const doc = await PDFDocument.create();
  const first = doc.addPage();
  first.drawText("Attendance report", { x: 24, y: 720 });
  first.drawText("The room seats 48 people in rows.", { x: 24, y: 590 });
  doc.addPage().drawText("A different venue seats 112.");
  assert.equal(
    await acceptedFileExcerpt(
      "report.pdf",
      new Uint8Array(await doc.save()),
      () => import("pdfjs-dist/legacy/build/pdf.mjs"),
    ),
    "The room seats 48 people in rows.",
  );
});

test("long excerpts are marked and a scanned first page has no excerpt", async () => {
  const bytes = new TextEncoder().encode("Occupancy report ".repeat(60));
  const excerpt = await acceptedFileExcerpt("notes.txt", bytes);
  assert.ok(excerpt && excerpt.endsWith("…") && excerpt.length <= 321);
  const doc = await PDFDocument.create();
  doc.addPage();
  assert.equal(
    await acceptedFileExcerpt(
      "scan.pdf",
      new Uint8Array(await doc.save()),
      () => import("pdfjs-dist/legacy/build/pdf.mjs"),
    ),
    null,
  );
});

test("reading only the start of a dense PDF still returns its opening passage", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage();
  page.drawText("Delivery is conditional on the quoted lead time.", {
    x: 20,
    y: 780,
  });
  for (let line = 0; line < 85; line++) {
    page.drawText(
      "Availability depends on written confirmation for each item.",
      { x: 20, y: 745 - line * 8, size: 7 },
    );
  }
  const excerpt = await acceptedFileExcerpt(
    "terms.pdf",
    new Uint8Array(await doc.save()),
    () => import("pdfjs-dist/legacy/build/pdf.mjs"),
  );
  assert.equal(excerpt, "Delivery is conditional on the quoted lead time.");
});
