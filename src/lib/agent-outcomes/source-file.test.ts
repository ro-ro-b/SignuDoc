import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { readOutcomeSourceFile } from "./source-file.ts";

test("text import retains the original byte fingerprint and text", async () => {
  const body = "Fictional proposal\nThe main hall seats 120 people.";
  const result = await readOutcomeSourceFile(new File([body], "proposal.txt"));
  assert.equal(result.name, "proposal.txt");
  assert.ok(
    result.content.includes(createHash("sha256").update(body).digest("hex")),
  );
  assert.ok(result.content.endsWith(body));
  await assert.rejects(
    readOutcomeSourceFile(new File([" "], "empty.txt")),
    /no text/,
  );
  await assert.rejects(
    readOutcomeSourceFile(new File(["test"], "unsupported.bin")),
    /Choose a PDF/,
  );
});
test("PDF import retains the cited page and original byte fingerprint", async () => {
  const doc = await PDFDocument.create();
  doc.addPage().drawText("Fictional floor plan");
  doc.addPage().drawText("The main hall seats 90 people.");
  const bytes = await doc.save();
  const f = new File([new Uint8Array(bytes)], "floor-plan.pdf");
  const { content } = await readOutcomeSourceFile(
    f,
    () => import("pdfjs-dist/legacy/build/pdf.mjs"),
  );
  assert.ok(content.includes(createHash("sha256").update(bytes).digest("hex")));
  assert.match(content, /\[Page 2\]\s*The main hall seats 90 people\./);
});
