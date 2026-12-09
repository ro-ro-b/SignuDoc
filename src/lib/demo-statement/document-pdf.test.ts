import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  PDFDict,
  PDFDocument,
  PDFName,
  PDFString,
  StandardFonts,
} from "pdf-lib";
import {
  readVerificationReferences,
  receiptFingerprint,
  receiptPayload,
  verifyReceipt,
} from "../../../public/verify/statement/receipt.mjs";
import { TenantError } from "../dual-tenant/protocol.ts";
import { createDocumentFile, decodeDocumentUpload } from "./document-pdf.ts";
import { DOCUMENT_MAX_PDF_BYTES } from "./policy.ts";

const reference = "SDOC-0123456789ABCDEFABCD";
const signed =
  (message: RegExp, status = 400) =>
  (error: unknown) =>
    error instanceof TenantError &&
    error.status === status &&
    message.test(error.message);

async function makePdf() {
  const pdf = await PDFDocument.create();
  pdf.setSubject("Original subject with café and 日本語");
  const page = pdf.addPage();
  page.drawText("Existing document content", {
    font: await pdf.embedFont(StandardFonts.Helvetica),
  });
  return pdf;
}

test("issuance preserves the complete input, subject and pages with both xref formats", async () => {
  const pdf = await makePdf();
  for (const useObjectStreams of [false, true]) {
    const source = Buffer.from(await pdf.save({ useObjectStreams }));
    const { bytes, key, proof, fingerprint } = await createDocumentFile(
      source,
      reference,
      "certificate",
    );
    assert.deepEqual(bytes.subarray(0, source.length), source);
    assert.match(
      bytes.toString("latin1"),
      /\/SignuDocReference \(SDOC-0123456789ABCDEFABCD\)/,
    );
    const parsed = await PDFDocument.load(bytes, { updateMetadata: false });
    assert.equal(parsed.getSubject(), pdf.getSubject());
    assert.equal(parsed.getPageCount(), 1);
    assert.deepEqual([...readVerificationReferences(bytes)], [reference]);
    assert.equal(
      proof.fileSha256,
      createHash("sha256").update(bytes).digest("hex"),
    );
    assert.equal(proof.issuer, "First Quote Studio");
    const signedFields = [
      "signudoc-issued-receipt",
      3,
      "ECDSA-P256-SHA256+ML-DSA-65",
      key,
      proof.postQuantumPublicKey,
      "signudoc-document-v2",
      proof.issuer,
      reference,
      "certificate",
      proof.fileSha256,
    ];
    assert.deepEqual(
      JSON.parse(Buffer.from(receiptPayload(proof, key)).toString()),
      signedFields,
    );
    assert.equal(
      fingerprint,
      createHash("sha256")
        .update(
          JSON.stringify([
            "signudoc-issued-receipt-fingerprint",
            ...signedFields,
            proof.signature,
            proof.postQuantumSignature,
          ]),
        )
        .digest("hex"),
    );
    assert.equal(await verifyReceipt(key, proof), true);
    const differentType = { ...proof, documentType: "invoice" };
    assert.equal(await verifyReceipt(key, differentType), false);
    assert.notEqual(await receiptFingerprint(key, differentType), fingerprint);
    assert.equal(
      await verifyReceipt(key, { ...proof, fileSha256: "0".repeat(64) }),
      false,
    );
    await assert.rejects(
      createDocumentFile(bytes, reference, "certificate"),
      signed(/already contains/),
    );
  }
});

test("rejects unreadable, page-free, protected, signed and already marked input", async () => {
  await assert.rejects(
    createDocumentFile(Buffer.from("%PDF-1.7\n%%EOF"), reference, "other"),
    signed(/could not be read/),
  );
  const empty = await PDFDocument.create();
  await assert.rejects(
    createDocumentFile(
      Buffer.from(await empty.save({ addDefaultPage: false })),
      reference,
      "other",
    ),
    signed(/at least one page/),
  );

  const protectedPdf = await makePdf();
  protectedPdf.context.trailerInfo.Encrypt = protectedPdf.context.register(
    protectedPdf.context.obj({ Filter: "Standard" }),
  );
  await assert.rejects(
    createDocumentFile(
      Buffer.from(await protectedPdf.save()),
      reference,
      "other",
    ),
    signed(/password-protected/),
  );

  const signedPdf = await makePdf();
  const signature = signedPdf.context.register(
    signedPdf.context.obj({ Type: "Sig", ByteRange: [0, 10, 20, 40] }),
  );
  signedPdf.catalog.set(
    PDFName.of("Perms"),
    signedPdf.context.obj({ DocMDP: signature }),
  );
  await assert.rejects(
    createDocumentFile(Buffer.from(await signedPdf.save()), reference, "other"),
    signed(/digitally signed/),
  );

  const issued = await makePdf();
  issued.context
    .lookup(issued.context.trailerInfo.Info, PDFDict)
    .set(
      PDFName.of("SignuDocReference"),
      PDFString.of("an unrecognised marker"),
    );
  await assert.rejects(
    createDocumentFile(Buffer.from(await issued.save()), reference, "other"),
    signed(/already contains/),
  );
});

test("enforces the raw size cap and strict base64 encoding", async () => {
  const pdf = await makePdf();
  const source = Buffer.from(await pdf.save());
  const atLimit = Buffer.concat([
    source,
    Buffer.alloc(DOCUMENT_MAX_PDF_BYTES - source.length, 0x20),
  ]);
  const upload = decodeDocumentUpload(atLimit.toString("base64"));
  assert.equal(upload.length, DOCUMENT_MAX_PDF_BYTES);
  assert.equal(await verifyReceiptForUpload(upload), true);
  for (const invalid of ["", "aQ", "aQ=", "aQ== ", "a_==", "aR=="]) {
    assert.throws(
      () => decodeDocumentUpload(invalid),
      signed(/standard base64/),
    );
  }
  const tooLarge = Buffer.alloc(DOCUMENT_MAX_PDF_BYTES + 1).toString("base64");
  assert.throws(
    () => decodeDocumentUpload(tooLarge),
    signed(/larger than 2 MiB/, 413),
  );
});

async function verifyReceiptForUpload(upload: Buffer) {
  const { key, proof } = await createDocumentFile(
    upload,
    reference,
    "employment-letter",
  );
  return verifyReceipt(key, proof);
}
