import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import {
  PDFArray,
  PDFDocument,
  PDFRawStream,
  PageSizes,
  decodePDFRawStream,
  type PDFPage,
} from "pdf-lib";

import { guestSignaturePlacement } from "../dual-tenant/draft.ts";
import { agreementLimits, agreementTemplates } from "./catalog.ts";
import { normalizeAgreementInput, readAgreementLibraryForm } from "./input.ts";
import { buildAgreementPdf } from "./pdf.ts";

const example = agreementTemplates[0]!.initial;

function content(page: PDFPage): string {
  const streams = page.node.Contents();
  assert.ok(streams instanceof PDFArray);
  return Array.from({ length: streams.size() }, (_, index) =>
    Buffer.from(
      decodePDFRawStream(streams.lookup(index, PDFRawStream)).decode(),
    ).toString("ascii"),
  ).join("\n");
}

test("the six library templates are valid and fit on one A4 page by default", async () => {
  assert.deepEqual(
    agreementTemplates.map(({ id }) => id),
    [
      "statement-of-work",
      "service-agreement",
      "work-order",
      "change-order",
      "creative-approval",
      "delivery-acceptance",
    ],
  );
  for (const { id, initial, name } of agreementTemplates) {
    assert.equal(initial.templateId, id);
    const result = await buildAgreementPdf(initial);
    const pdf = await PDFDocument.load(result.pdf, { updateMetadata: false });
    assert.equal(result.pageCount, 1);
    assert.equal(pdf.getPageCount(), result.pageCount);
    assert.deepEqual(
      [pdf.getPage(0).getWidth(), pdf.getPage(0).getHeight()],
      PageSizes.A4,
    );
    assert.equal(pdf.getTitle(), initial.title);
    assert.equal(pdf.getSubject(), name);
  }
});

test("multipart requests require one supported action and a single valid JSON document", () => {
  const form = new FormData();
  form.set("action", "preview");
  form.set("document", JSON.stringify(example));
  assert.deepEqual(readAgreementLibraryForm(form), {
    action: "preview",
    document: example,
  });

  form.append("action", "save");
  assert.throws(() => readAgreementLibraryForm(form), /preview or save/);
  form.set("action", "send");
  assert.throws(() => readAgreementLibraryForm(form), /preview or save/);
  form.set("action", "save");
  assert.throws(
    () => readAgreementLibraryForm(form),
    /valid draft save request ID/,
  );
  const requestId = randomUUID();
  form.set("requestId", requestId);
  assert.deepEqual(readAgreementLibraryForm(form), {
    action: "save",
    document: example,
    requestId,
  });
  form.append("requestId", requestId);
  assert.throws(
    () => readAgreementLibraryForm(form),
    /valid draft save request ID/,
  );
  form.set("requestId", requestId);
  form.append("document", "{}");
  assert.throws(() => readAgreementLibraryForm(form), /one agreement document/);
  form.set("document", " ");
  assert.throws(() => readAgreementLibraryForm(form), /could not be read/);
  form.set("document", " ".repeat(128 * 1024 + 1));
  assert.throws(
    () => readAgreementLibraryForm(form),
    /within the length limits/,
  );
  form.set("document", "{}");
  form.set("guestWallet", "not accepted through this route");
  assert.throws(() => readAgreementLibraryForm(form), /unsupported field/);
});

test("the renderer validates field and total sizes, IDs, and visible formatting", async () => {
  assert.throws(
    () => normalizeAgreementInput({ ...example, templateId: "quote" }),
    /from the Agreement Library/,
  );
  assert.throws(
    () => normalizeAgreementInput({ ...example, layout: "vertical" }),
    /layout/,
  );
  assert.throws(
    () => normalizeAgreementInput({ ...example, palette: "" }),
    /palette/,
  );
  assert.throws(
    () =>
      normalizeAgreementInput({
        ...example,
        title: "a".repeat(agreementLimits.title + 1),
      }),
    /160/,
  );
  assert.throws(
    () =>
      normalizeAgreementInput({
        ...example,
        reference: "a".repeat(agreementLimits.reference + 1),
      }),
    /60/,
  );
  assert.throws(
    () => normalizeAgreementInput({ ...example, to: "" }),
    /who the agreement is for/,
  );
  assert.throws(
    () => normalizeAgreementInput({ ...example, title: "\u0085" }),
    /Enter the agreement title/,
  );
  assert.throws(
    () => normalizeAgreementInput({ ...example, title: "\u0344".repeat(81) }),
    /160/,
  );
  assert.throws(
    () => normalizeAgreementInput({ ...example, sections: [] }),
    /1 to 12/,
  );
  assert.throws(
    () =>
      normalizeAgreementInput({
        ...example,
        sections: [{ heading: "Payment", body: " A\u200f$220" }],
      }),
    /hidden or unsupported formatting/,
  );
  assert.throws(
    () =>
      normalizeAgreementInput({
        ...example,
        sections: [
          {
            heading: "Payment",
            body: "A".repeat(agreementLimits.sectionBody + 1),
          },
        ],
      }),
    /4000/,
  );
  assert.throws(
    () =>
      normalizeAgreementInput({
        ...example,
        sections: Array.from({ length: 5 }, (_, index) => ({
          heading: `Clause ${index + 1}`,
          body: "A".repeat(agreementLimits.sectionBody),
        })),
      }),
    /combined section text/,
  );
  await assert.rejects(
    buildAgreementPdf({ ...example, title: "Approval 🫠" }),
    /PDF fonts cannot display/,
  );
});

test("preview and save render identical bytes, while styling changes the page", async () => {
  const rendered = await buildAgreementPdf(example);
  const saved = await buildAgreementPdf(JSON.parse(JSON.stringify(example)));
  assert.deepEqual(saved.pdf, rendered.pdf);
  assert.equal(saved.filename, "statement-of-work-SOW-028.pdf");
  const doc = await PDFDocument.load(rendered.pdf, { updateMetadata: false });
  const before = content(doc.getPage(0));
  for (const changed of [
    { ...example, palette: "forest" },
    { ...example, layout: "ledger" },
    { ...example, layout: "minimal" },
  ]) {
    const generated = await buildAgreementPdf(changed);
    const pdf = await PDFDocument.load(generated.pdf, {
      updateMetadata: false,
    });
    assert.notEqual(content(pdf.getPage(0)), before);
  }
});

test("long multilingual terms paginate with a single signing box on the final page", async () => {
  const title = "Évaluation — Łukasz 山田";
  const result = await buildAgreementPdf({
    ...example,
    title,
    from: "田中商事",
    sections: [
      {
        heading: "納品条件 — Delivery terms",
        body:
          "The team reviews the complete file list for naming and completeness. Café and partner names need accents preserved.\n".repeat(
            30,
          ) + "最終チェック",
      },
      {
        heading: "Final check",
        body: "Delivery includes the signed approval.",
      },
    ],
  });
  const doc = await PDFDocument.load(result.pdf, { updateMetadata: false });
  assert.equal(doc.getTitle(), title);
  assert.equal(doc.getPageCount(), result.pageCount);
  assert.ok(result.pageCount > 1);
  const [width, height] = PageSizes.A4;
  const placement = guestSignaturePlacement(0, 1);
  const x = width * placement.x;
  const y = height * (1 - placement.y) - height * placement.height;
  const signingBoxOrigin = `1 0 0 1 ${x} ${y} cm`;
  const pages = doc.getPages();
  assert.ok(
    pages
      .slice(0, -1)
      .every((page) => !content(page).includes(signingBoxOrigin)),
  );
  assert.ok(content(pages.at(-1)!).includes(signingBoxOrigin));
});
