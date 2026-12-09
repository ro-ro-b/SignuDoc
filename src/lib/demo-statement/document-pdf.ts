import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFObjectParser,
  PDFRawStream,
  PDFRef,
  PDFString,
} from "pdf-lib";
import {
  readVerificationReferences,
  type SandboxWorkspace,
} from "../../../public/verify/statement/receipt.mjs";
import { TenantError } from "../dual-tenant/protocol.ts";
import { isPasswordException, looksLikePdf } from "../pdf-import-rules.ts";
import { signReceipt, type IssuanceSignatures } from "./pdf.ts";
import {
  DOCUMENT_ISSUER,
  DOCUMENT_MAX_BASE64_BYTES,
  DOCUMENT_MAX_ISSUED_BYTES,
  DOCUMENT_MAX_PDF_BYTES,
  type DocumentType,
} from "./policy.ts";

export type DocumentProof = IssuanceSignatures & {
  issuer: string;
  reference: string;
  documentType: DocumentType;
  sandboxWorkspace?: SandboxWorkspace;
  fileSha256: string;
};

const marker = PDFName.of("SignuDocReference");
const name = PDFName.of;

const invalidPdf = (message: string, status = 400) =>
  new TenantError("invalid_request", message, status);
const unreadable = () =>
  invalidPdf(
    "This PDF could not be read. Upload a readable PDF with at least one page.",
  );
const protectedPdf = () =>
  invalidPdf(
    "This PDF is password-protected or encrypted. Upload an unprotected copy.",
  );
const signedPdf = () =>
  invalidPdf(
    "This PDF is digitally signed or certified. Upload an unsigned copy.",
  );
const issuedPdf = () =>
  invalidPdf(
    "This PDF already contains a SignuDoc verification reference. Upload the original version.",
  );

export function decodeDocumentUpload(base64: string) {
  const tooLarge = () => invalidPdf("This PDF is larger than 2 MiB.", 413);
  if (base64.length > DOCUMENT_MAX_BASE64_BYTES) throw tooLarge();
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > DOCUMENT_MAX_PDF_BYTES) throw tooLarge();
  if (bytes.length === 0 || bytes.toString("base64") !== base64) {
    throw invalidPdf("Send the PDF as standard base64.");
  }
  return bytes;
}

function checkDocument(document: PDFDocument, text: string) {
  if (document.getPageCount() < 1) throw unreadable();
  // Also reject signature evidence in earlier incremental revisions. Inspect parsed
  // objects for escaped names, direct dictionaries and compressed object streams.
  if (/\/ByteRange\s*\[|\/DocMDP\b/.test(text)) throw signedPdf();
  if (/\/SignuDocReference(?=[\s\[\]<>()/])/.test(text)) throw issuedPdf();
  const pending = document.context
    .enumerateIndirectObjects()
    .map(([, object]) => object);
  while (pending.length > 0) {
    const object = pending.pop();
    const dict = object instanceof PDFRawStream ? object.dict : object;
    if (dict instanceof PDFDict) {
      if (dict.has(marker)) throw issuedPdf();
      if (
        dict.has(name("ByteRange")) ||
        dict.has(name("DocMDP")) ||
        dict.has(name("UR")) ||
        dict.has(name("UR3")) ||
        dict.has(name("DSS")) ||
        (dict.lookup(name("FT")) === name("Sig") && dict.has(name("V")))
      ) {
        throw signedPdf();
      }
      for (const child of dict.values()) pending.push(child);
    } else if (object instanceof PDFArray) {
      for (const child of object.asArray()) pending.push(child);
    }
  }
}

function latestTrailer(document: PDFDocument, bytes: Buffer, text: string) {
  const end =
    /startxref[\0\t\n\f\r ]+(\d+)[\0\t\n\f\r ]+%%EOF[\0\t\n\f\r ]*$/.exec(text);
  if (!end) throw unreadable();
  const previous = Number(end[1]);
  if (
    !Number.isSafeInteger(previous) ||
    previous < 0 ||
    previous >= end.index
  ) {
    throw unreadable();
  }
  const section = text.slice(previous, end.index);
  if (/^xref\s/.test(section)) {
    const trailer = /\btrailer\s*(?=<<)/.exec(section);
    if (!trailer) throw unreadable();
    const start = previous + trailer.index + trailer[0].length;
    const dict = PDFObjectParser.forBytes(
      bytes.subarray(start, end.index),
      document.context,
    ).parseObject();
    if (dict instanceof PDFDict) return { previous, dict };
  } else {
    const object = /^\d+\s+\d+\s+obj\b/.exec(section);
    if (object) {
      const stream = PDFObjectParser.forBytes(
        bytes.subarray(previous + object[0].length, end.index),
        document.context,
      ).parseObject();
      if (
        stream instanceof PDFRawStream &&
        stream.dict.lookup(name("Type")) === name("XRef")
      ) {
        return { previous, dict: stream.dict };
      }
    }
  }
  throw unreadable();
}

function appendReference(
  document: PDFDocument,
  bytes: Buffer,
  text: string,
  reference: string,
) {
  const { previous, dict } = latestTrailer(document, bytes, text);
  const { context } = document;
  const { Root, Info, ID } = context.trailerInfo;
  const size = dict.lookupMaybe(name("Size"), PDFNumber)?.asNumber();
  if (
    !(Root instanceof PDFRef) ||
    !size ||
    !Number.isSafeInteger(size) ||
    size < 1
  ) {
    throw unreadable();
  }
  const info = Info
    ? context.lookup(Info, PDFDict).clone(context)
    : PDFDict.withContext(context);
  info.set(marker, PDFString.of(reference));
  const objectId = Math.max(size, context.largestObjectNumber + 1);
  if (objectId >= 2 ** 31 - 1) throw unreadable();

  // A metadata-only incremental update retains every source byte and all page,
  // form and annotation objects. The new trailer links to either xref format.
  const offset = bytes.length + 1;
  const entry = Buffer.alloc(info.sizeInBytes());
  info.copyBytesInto(entry, 0);
  const object = Buffer.concat([
    Buffer.from(`\n${objectId} 0 obj\n`),
    entry,
    Buffer.from("\nendobj\n"),
  ]);
  const id = ID === undefined ? "" : ` /ID ${ID.toString()}`;
  const xref = Buffer.from(
    `xref\n${objectId} 1\n${String(offset).padStart(10, "0")} 00000 n \n` +
      `trailer\n<< /Size ${objectId + 1} /Root ${Root} /Info ${objectId} 0 R /Prev ${previous}${id} >>\n` +
      `startxref\n${bytes.length + object.length}\n%%EOF\n`,
    "latin1",
  );
  if (bytes.length + object.length + xref.length > DOCUMENT_MAX_ISSUED_BYTES) {
    throw invalidPdf(
      "This PDF's metadata is too large to add a verification reference.",
      413,
    );
  }
  return Buffer.concat([bytes, object, xref]);
}

export async function createDocumentFile(
  bytes: Buffer,
  reference: string,
  documentType: DocumentType,
  issuer: string = DOCUMENT_ISSUER,
  sandboxWorkspace?: SandboxWorkspace,
) {
  if (!looksLikePdf(bytes)) throw unreadable();
  if (readVerificationReferences(bytes).size > 0) throw issuedPdf();
  const text = bytes.toString("latin1");
  let issued: Buffer;
  try {
    const document = await PDFDocument.load(bytes, {
      ignoreEncryption: false,
      updateMetadata: false,
      throwOnInvalidObject: true,
    });
    checkDocument(document, text);
    issued = appendReference(document, bytes, text, reference);
  } catch (error) {
    if (error instanceof TenantError) throw error;
    throw isPasswordException(error) ? protectedPdf() : unreadable();
  }
  return signReceipt(issued, {
    issuer,
    reference,
    documentType,
    ...(sandboxWorkspace && { sandboxWorkspace }),
  });
}
