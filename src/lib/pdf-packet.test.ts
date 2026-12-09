import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  degrees,
} from "pdf-lib";

import {
  buildPacketFileName,
  choosePacketOutput,
  combinePdfPacket,
  inspectPacketSource,
  PacketCombineError,
  sha256Hex,
} from "./pdf-packet.ts";
import { importPdfDocument } from "./services/document-import.ts";
import { MAX_UPLOAD_SIZE_BYTES } from "./types/domain.ts";

// Pages are told apart by their width: page n of a document made by
// makePdf(base, ...) is base + n points wide.
async function makePdf(
  base: number,
  pageCount: number,
  {
    height = 792,
    rotate = 0,
    save = {},
  }: {
    height?: number;
    rotate?: number;
    save?: Parameters<PDFDocument["save"]>[0];
  } = {},
): Promise<Uint8Array> {
  const document = await PDFDocument.create();

  for (let page = 1; page <= pageCount; page += 1) {
    const added = document.addPage([base + page, height]);

    added.setRotation(degrees(rotate));
  }

  return document.save(save);
}

function widths(document: PDFDocument): number[] {
  return document.getPages().map((page) => page.getWidth());
}

async function addSignatureField(
  bytes: Uint8Array,
  { signed }: { signed: boolean },
): Promise<Uint8Array> {
  const document = await PDFDocument.load(bytes);
  const context = document.context;
  const fieldEntries: Record<string, unknown> = {
    FT: "Sig",
    T: PDFString.of("Signature1"),
  };

  if (signed) {
    fieldEntries.V = context.register(
      context.obj({
        ByteRange: [0, 10, 20, 10],
        Contents: PDFHexString.of("00"),
        Filter: "Adobe.PPKLite",
        SubFilter: "adbe.pkcs7.detached",
        Type: "Sig",
      }),
    );
  }

  const fieldRef = context.register(
    context.obj(fieldEntries as Parameters<typeof context.obj>[0]),
  );

  document.catalog.set(
    PDFName.of("AcroForm"),
    context.obj({ Fields: [fieldRef], SigFlags: 3 }),
  );

  return document.save();
}

test("a readable PDF is accepted and its pages counted", async () => {
  const inspection = await inspectPacketSource({
    bytes: await makePdf(600, 3),
    contentType: "application/pdf",
    filename: "Agreement.PDF",
  });

  assert.deepEqual(inspection, { ok: true, pageCount: 3, signed: false });
});

test("a file is held to the same rules as an upload", async () => {
  const pdf = await makePdf(600, 1);
  const expectCode = async (
    input: Parameters<typeof inspectPacketSource>[0],
    code: string,
  ) => {
    const inspection = await inspectPacketSource(input);

    assert.equal(inspection.ok, false);
    assert.equal(inspection.ok ? null : inspection.problem.code, code);
  };

  await expectCode({ bytes: pdf, filename: "scan.png" }, "invalid_type");
  await expectCode(
    { bytes: pdf, contentType: "image/png", filename: "scan.pdf" },
    "invalid_type",
  );
  await expectCode(
    { bytes: new TextEncoder().encode("not a pdf"), filename: "a.pdf" },
    "invalid_type",
  );
  await expectCode(
    { bytes: new TextEncoder().encode("%PDF-1.7 broken"), filename: "a.pdf" },
    "unreadable_pdf",
  );

  const tooLarge = new Uint8Array(MAX_UPLOAD_SIZE_BYTES + 1);

  tooLarge.set(new TextEncoder().encode("%PDF-1.7"));
  await expectCode({ bytes: tooLarge, filename: "big.pdf" }, "too_large");

  // A trailer naming an encryption dictionary: refused before it is parsed.
  const encrypted = new TextEncoder().encode(
    `${new TextDecoder("latin1").decode(pdf)}\ntrailer << /Encrypt 9 0 R >>`,
  );

  await expectCode(
    { bytes: encrypted, filename: "locked.pdf" },
    "encrypted_pdf",
  );

  // The server refuses the same files for the same reasons.
  for (const [body, filename] of [
    [encrypted, "locked.pdf"],
    [tooLarge, "big.pdf"],
  ] as const) {
    await assert.rejects(importPdfDocument({ body, filename }));
  }
});

test("an XFA form is refused even when its dictionary is compressed", async () => {
  const document = await PDFDocument.create();

  document.addPage([600, 800]);
  document.catalog.set(
    PDFName.of("AcroForm"),
    document.context.obj({ Fields: [], XFA: PDFString.of("<xdp/>") }),
  );

  // Object streams put the AcroForm where a plain text scan cannot see it.
  const bytes = await document.save({ useObjectStreams: true });
  const inspection = await inspectPacketSource({ bytes, filename: "form.pdf" });

  assert.equal(
    inspection.ok ? null : inspection.problem.code,
    "unsupported_variant",
  );
});

test("a PDF with no pages is refused", async () => {
  const empty = await (
    await PDFDocument.create()
  ).save({
    addDefaultPage: false,
  });
  const inspection = await inspectPacketSource({
    bytes: empty,
    filename: "empty.pdf",
  });

  assert.equal(inspection.ok ? null : inspection.problem.code, "empty_pdf");
});

test("a signed or certified PDF is recognised; an empty signature field is not", async () => {
  const plain = await makePdf(600, 2);
  const signed = await addSignatureField(plain, { signed: true });
  const unsigned = await addSignatureField(plain, { signed: false });
  const certifiedDocument = await PDFDocument.load(plain);

  certifiedDocument.catalog.set(
    PDFName.of("Perms"),
    certifiedDocument.context.obj({
      DocMDP: certifiedDocument.context.obj({ Type: "Sig" }),
    }),
  );

  const certified = await certifiedDocument.save();

  for (const [bytes, expected] of [
    [signed, true],
    [certified, true],
    [unsigned, false],
  ] as const) {
    const inspection = await inspectPacketSource({ bytes, filename: "x.pdf" });

    assert.equal(inspection.ok, true);
    assert.equal(inspection.ok && inspection.signed, expected);
  }

  // Combining it would break the signature, so the composer refuses.
  await assert.rejects(
    combinePdfPacket(
      [
        { bytes: signed, name: "Signed contract", pages: [1, 2] },
        { bytes: plain, name: "Appendix", pages: [1] },
      ],
      { title: "Packet" },
    ),
    (error: unknown) =>
      error instanceof PacketCombineError &&
      /Signed contract: This PDF is already digitally signed/.test(
        error.message,
      ),
  );
});

test("one whole file goes up unchanged; anything else is combined", () => {
  assert.equal(
    choosePacketOutput([{ pageCount: 3, pages: [1, 2, 3] }]),
    "original",
  );
  assert.equal(
    choosePacketOutput([{ pageCount: 3, pages: [1, 2] }]),
    "combined",
  );
  assert.equal(
    choosePacketOutput([{ pageCount: 3, pages: [3, 2, 1] }]),
    "combined",
  );
  assert.equal(
    choosePacketOutput([
      { pageCount: 1, pages: [1] },
      { pageCount: 1, pages: [1] },
    ]),
    "combined",
  );
});

test("the chosen pages are combined in order, once, with a bookmark per document", async () => {
  const agreement = await makePdf(600, 3);
  // Landscape pages, turned: the rotation must survive the copy.
  const appendix = await makePdf(700, 2, { height: 500, rotate: 90 });
  const combined = await combinePdfPacket(
    [
      { bytes: agreement, name: "Agreement", pages: [3, 1] },
      { bytes: appendix, name: "Appendix A — rates", pages: [1, 2] },
    ],
    { title: "Master services agreement" },
  );

  assert.equal(combined.pageCount, 4);
  assert.deepEqual(combined.documents, [
    { firstPage: 1, lastPage: 2, name: "Agreement" },
    { firstPage: 3, lastPage: 4, name: "Appendix A — rates" },
  ]);

  const output = await PDFDocument.load(combined.bytes, {
    updateMetadata: false,
  });

  assert.deepEqual(widths(output), [603, 601, 701, 702]);
  assert.deepEqual(
    output.getPages().map((page) => page.getRotation().angle),
    [0, 0, 90, 90],
  );
  assert.equal(output.getTitle(), "Master services agreement");
  assert.equal(output.getProducer(), "SignuDoc");

  // The bookmarks name each document and open at its first page.
  const outlines = output.catalog.lookup(PDFName.of("Outlines"), PDFDict);
  const pageRefs = output.getPages().map((page) => page.ref.toString());
  const entries: { page: number; title: string }[] = [];
  let item = outlines.lookupMaybe(PDFName.of("First"), PDFDict);

  while (item) {
    const destination = item.lookup(PDFName.of("Dest"), PDFArray);
    const target = destination.get(0);

    assert.ok(target instanceof PDFRef);
    entries.push({
      page: pageRefs.indexOf(target.toString()) + 1,
      title: item.lookup(PDFName.of("Title"), PDFHexString).decodeText(),
    });
    item = item.lookupMaybe(PDFName.of("Next"), PDFDict);
  }

  assert.deepEqual(entries, [
    { page: 1, title: "Agreement" },
    { page: 3, title: "Appendix A — rates" },
  ]);
  assert.equal(outlines.lookup(PDFName.of("Count"), PDFNumber).asNumber(), 2);

  // The server reads the combined file like any other upload.
  const imported = await importPdfDocument({
    body: combined.bytes,
    contentType: "application/pdf",
    filename: buildPacketFileName(["Agreement", "Appendix A — rates"]),
  });

  assert.equal(imported.pageCount, 4);
  assert.deepEqual(
    imported.pages.map((page) => page.widthPt),
    [603, 601, 701, 702],
  );
});

test("a combined PDF over the upload limit, or pages that are not there, are refused", async () => {
  const agreement = await makePdf(600, 3);

  await assert.rejects(
    combinePdfPacket([{ bytes: agreement, name: "Agreement", pages: [1] }], {
      maxSizeBytes: 100,
      title: "Small",
    }),
    /The combined PDF would be \d+ KB, over the 1 KB limit\. Remove a document or choose fewer pages\./,
  );

  for (const pages of [[4], [0], [1, 1], []]) {
    await assert.rejects(
      combinePdfPacket([{ bytes: agreement, name: "Agreement", pages }], {
        title: "Packet",
      }),
      /Agreement: the pages chosen are not all in this PDF/,
    );
  }
});

test("the combined file gets a name a server and a person can both read", () => {
  assert.equal(
    buildPacketFileName(["Agreement.pdf", "Appendix A"]),
    "Agreement + Appendix A.pdf",
  );
  assert.equal(buildPacketFileName(["A", "B", "C"]), "A + 2 more.pdf");
  assert.equal(buildPacketFileName(["Lease"]), "Lease (selected pages).pdf");
  assert.equal(
    buildPacketFileName(['a/b:c*"d', "\u202egnp.exe"]),
    "a-b-c-d + gnp.exe.pdf",
  );
  assert.ok(buildPacketFileName(["x".repeat(400), "y"]).length <= 124);
  assert.equal(buildPacketFileName([]), "Combined document.pdf");
});

test("fingerprints match the server's SHA-256", async () => {
  const bytes = await makePdf(600, 1);

  assert.equal(
    await sha256Hex(bytes),
    createHash("sha256").update(bytes).digest("hex"),
  );
});
