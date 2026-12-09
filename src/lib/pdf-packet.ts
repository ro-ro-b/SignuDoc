import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFRef,
} from "pdf-lib";

import {
  findImportRequestProblem,
  formatUploadLimit,
  getPdfImportErrorMessage,
  isPasswordException,
  looksLikePdf,
  maybeContainsEncrypt,
  maybeContainsXfa,
  type PdfImportFailureCode,
} from "./pdf-import-rules.ts";
import { buildPacketFileName, cleanPacketText } from "./pdf-packet-text.ts";
import { isEveryPageInOrder } from "./pdf-page-selection.ts";
import { MAX_UPLOAD_SIZE_BYTES } from "./types/domain.ts";

// Combining an agreement and its appendices into the one PDF an envelope is
// made from. It runs in the sender's browser, before anything is uploaded,
// for both the New envelope page and the public Combine PDFs tool, so the
// two always produce the same file from the same choices.
//
// The result is one ordinary PDF: every signer sees every page, and signing
// seals it once. It is not a set of documents with different viewers.
//
// Every file is held to the same rules as an upload (pdf-import-rules.ts),
// and the server checks the combined PDF again like any other upload.

export type PacketSourceProblemCode =
  PdfImportFailureCode | "empty_pdf" | "signed_pdf";

export type PacketSourceProblem = {
  code: PacketSourceProblemCode;
  message: string;
};

export type PacketSourceInspection =
  | {
      ok: true;
      pageCount: number;
      /**
       * Carries a digital signature (or a certification) that combining
       * would break. Such a file can still be sent on its own, unchanged.
       */
      signed: boolean;
    }
  | { ok: false; problem: PacketSourceProblem };

const SIGNED_PDF_MESSAGE =
  "This PDF is already digitally signed. Combining it with other pages would break that signature, so send it in an envelope of its own.";

function problem(
  code: PacketSourceProblemCode,
  message?: string,
): { ok: false; problem: PacketSourceProblem } {
  return {
    ok: false,
    problem: {
      code,
      message:
        message ??
        (code === "empty_pdf"
          ? "This PDF has no pages."
          : code === "signed_pdf"
            ? SIGNED_PDF_MESSAGE
            : getPdfImportErrorMessage(code)),
    },
  };
}

export function signedPdfMessage(): string {
  return SIGNED_PDF_MESSAGE;
}

/**
 * True when the document carries a signature that changing it would break:
 * a signature field that has been signed, or a certification (DocMDP).
 * Reader usage rights (UR3) are not counted; they do not attest content.
 */
function hasDigitalSignature(document: PDFDocument): boolean {
  const catalog = document.catalog;
  const permissions = catalog.lookupMaybe(PDFName.of("Perms"), PDFDict);

  if (permissions?.has(PDFName.of("DocMDP"))) {
    return true;
  }

  const acroForm = catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict);
  const fields = acroForm?.lookupMaybe(PDFName.of("Fields"), PDFArray);

  if (!fields) {
    return false;
  }

  // Walks the field tree without building pdf-lib's form, which would add
  // an AcroForm to a document that has none and can throw on odd ones.
  const pending: unknown[] = fields.asArray();
  const visited = new Set<string>();

  while (pending.length > 0) {
    const entry = pending.pop();
    const ref = entry instanceof PDFRef ? entry : null;

    if (ref) {
      if (visited.has(ref.toString())) {
        continue;
      }

      visited.add(ref.toString());
    }

    const field = ref
      ? document.context.lookupMaybe(ref, PDFDict)
      : entry instanceof PDFDict
        ? entry
        : undefined;

    if (!field) {
      continue;
    }

    const fieldType = field.lookupMaybe(PDFName.of("FT"), PDFName);

    if (fieldType === PDFName.of("Sig") && field.has(PDFName.of("V"))) {
      return true;
    }

    const kids = field.lookupMaybe(PDFName.of("Kids"), PDFArray);

    if (kids && visited.size < 50_000) {
      pending.push(...kids.asArray());
    }
  }

  return false;
}

function hasXfaForm(document: PDFDocument): boolean {
  const acroForm = document.catalog.lookupMaybe(
    PDFName.of("AcroForm"),
    PDFDict,
  );

  return Boolean(acroForm?.has(PDFName.of("XFA")));
}

async function loadSourcePdf(bytes: Uint8Array): Promise<PDFDocument> {
  // pdf-lib keeps a reference to the bytes it reads; it is given a copy so
  // the caller's buffer stays its own.
  return PDFDocument.load(bytes.slice(), {
    ignoreEncryption: false,
    updateMetadata: false,
  });
}

type ReadSource =
  | { document: PDFDocument; ok: true; pageCount: number; signed: boolean }
  | { ok: false; problem: PacketSourceProblem };

async function readPacketSource(input: {
  bytes: Uint8Array;
  contentType?: string | null;
  filename: string;
}): Promise<ReadSource> {
  const requestProblem = findImportRequestProblem({
    contentType: input.contentType,
    filename: input.filename,
    sizeBytes: input.bytes.length,
  });

  if (requestProblem) {
    return problem(requestProblem);
  }

  if (!looksLikePdf(input.bytes)) {
    return problem("invalid_type");
  }

  if (maybeContainsEncrypt(input.bytes)) {
    return problem("encrypted_pdf");
  }

  let document: PDFDocument;

  try {
    document = await loadSourcePdf(input.bytes);
  } catch (error) {
    return problem(
      isPasswordException(error)
        ? "encrypted_pdf"
        : maybeContainsXfa(input.bytes)
          ? "unsupported_variant"
          : "unreadable_pdf",
    );
  }

  let pageCount: number;

  try {
    if (maybeContainsXfa(input.bytes) || hasXfaForm(document)) {
      return problem("unsupported_variant");
    }

    pageCount = document.getPageCount();
  } catch {
    // pdf-lib reads almost anything that starts like a PDF. One without a
    // usable catalog or page tree is as unreadable here as on the server.
    return problem("unreadable_pdf");
  }

  if (pageCount === 0) {
    return problem("empty_pdf");
  }

  let signed = false;

  try {
    signed = hasDigitalSignature(document);
  } catch {
    // A field tree too odd to walk is not a reason to refuse the file.
  }

  return { document, ok: true, pageCount, signed };
}

/**
 * Checks one file the sender wants to combine, with the same rules the
 * server applies to an upload, and counts its pages.
 */
export async function inspectPacketSource(input: {
  bytes: Uint8Array;
  contentType?: string | null;
  filename: string;
  requireStaticPages?: boolean;
}): Promise<PacketSourceInspection> {
  const source = await readPacketSource(input);

  if (source.ok && !source.signed && input.requireStaticPages) {
    try {
      const form = source.document.catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict);
      const fields = form?.lookupMaybe(PDFName.of("Fields"), PDFArray);
      const hasWidget = source.document.getPages().some((page) =>
        page.node.Annots()?.asArray().some((ref) => {
          const annotation = source.document.context.lookupMaybe(ref, PDFDict);
          return annotation?.get(PDFName.of("Subtype")) === PDFName.of("Widget");
        }),
      );
      if (fields?.size() || hasWidget) {
        return problem(
          "unsupported_variant",
          "This PDF has interactive form fields. Export a static PDF to include its visible contents in a package.",
        );
      }
    } catch {
      return problem("unsupported_variant");
    }
  }

  return source.ok
    ? { ok: true, pageCount: source.pageCount, signed: source.signed }
    : source;
}

export type PacketOutput = "combined" | "original";

/**
 * One file sent with every page in its own order goes up exactly as it is,
 * byte for byte, as an upload always has. Anything else is combined.
 */
export function choosePacketOutput(
  documents: readonly { pageCount: number; pages: readonly number[] }[],
): PacketOutput {
  const [only] = documents;

  return documents.length === 1 &&
    only &&
    isEveryPageInOrder(only.pages, only.pageCount)
    ? "original"
    : "combined";
}

export { buildPacketFileName };

export class PacketCombineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PacketCombineError";
  }
}

export type PacketPart = {
  bytes: Uint8Array;
  /** Shown as the document's bookmark in the combined PDF. */
  name: string;
  /** Pages to take, counting from 1, in the order they should appear. */
  pages: readonly number[];
};

export type CombinedPacket = {
  bytes: Uint8Array;
  documents: { firstPage: number; lastPage: number; name: string }[];
  pageCount: number;
};

/**
 * Adds a bookmark for each document, at its first page, so anyone reading
 * the finished PDF can find where the appendix starts.
 */
function addDocumentBookmarks(
  document: PDFDocument,
  entries: readonly { pageIndex: number; title: string }[],
): void {
  if (entries.length === 0) {
    return;
  }

  const context = document.context;
  const outlineRef = context.nextRef();
  const itemRefs = entries.map(() => context.nextRef());

  entries.forEach((entry, index) => {
    const item = context.obj({
      Dest: [document.getPage(entry.pageIndex).ref, "Fit"],
      Parent: outlineRef,
      Title: PDFHexString.fromText(entry.title),
    });

    if (index > 0) {
      item.set(PDFName.of("Prev"), itemRefs[index - 1]!);
    }

    if (index < entries.length - 1) {
      item.set(PDFName.of("Next"), itemRefs[index + 1]!);
    }

    context.assign(itemRefs[index]!, item);
  });

  context.assign(
    outlineRef,
    context.obj({
      Count: entries.length,
      First: itemRefs[0]!,
      Last: itemRefs[itemRefs.length - 1]!,
      Type: "Outlines",
    }),
  );
  document.catalog.set(PDFName.of("Outlines"), outlineRef);
  document.catalog.set(PDFName.of("PageMode"), PDFName.of("UseOutlines"));
}

/**
 * Copies the chosen pages of each file, in order, into one new PDF. Each
 * file is read again here and refused if it is no longer what was
 * inspected; the result is refused if it is larger than an upload may be.
 */
export async function combinePdfPacket(
  parts: readonly PacketPart[],
  {
    maxSizeBytes = MAX_UPLOAD_SIZE_BYTES,
    title,
  }: { maxSizeBytes?: number; title: string },
): Promise<CombinedPacket> {
  if (parts.length === 0) {
    throw new PacketCombineError("Add at least one PDF.");
  }

  const output = await PDFDocument.create();
  const bookmarks: { pageIndex: number; title: string }[] = [];
  const documents: CombinedPacket["documents"] = [];

  for (const part of parts) {
    const source = await readPacketSource({
      bytes: part.bytes,
      filename: "document.pdf",
    });

    if (!source.ok) {
      throw new PacketCombineError(`${part.name}: ${source.problem.message}`);
    }

    // Copying pages out of a signed PDF would leave its signature behind,
    // broken. It can only go out on its own, exactly as it is.
    if (source.signed) {
      throw new PacketCombineError(`${part.name}: ${SIGNED_PDF_MESSAGE}`);
    }

    if (
      part.pages.length === 0 ||
      new Set(part.pages).size !== part.pages.length ||
      part.pages.some(
        (page) =>
          !Number.isInteger(page) || page < 1 || page > source.pageCount,
      )
    ) {
      throw new PacketCombineError(
        `${part.name}: the pages chosen are not all in this PDF.`,
      );
    }

    const copied = await output.copyPages(
      source.document,
      part.pages.map((page) => page - 1),
    );
    const firstPageIndex = output.getPageCount();

    for (const page of copied) {
      output.addPage(page);
    }

    bookmarks.push({
      pageIndex: firstPageIndex,
      title: cleanPacketText(part.name) || "Document",
    });
    documents.push({
      firstPage: firstPageIndex + 1,
      lastPage: output.getPageCount(),
      name: part.name,
    });
  }

  addDocumentBookmarks(output, bookmarks);
  output.setTitle(cleanPacketText(title) || "Combined document");
  output.setProducer("SignuDoc");
  output.setCreator("SignuDoc PDF packet composer");

  const pageCount = output.getPageCount();
  const bytes = await output.save({
    addDefaultPage: false,
    useObjectStreams: true,
  });

  if (bytes.length > maxSizeBytes) {
    throw new PacketCombineError(
      `The combined PDF would be ${formatBytes(bytes.length)}, over the ${formatUploadLimit(maxSizeBytes)} limit. Remove a document or choose fewer pages.`,
    );
  }

  return { bytes, documents, pageCount };
}

/** "1.4 MB" or "640 KB". */
export function formatBytes(sizeInBytes: number): string {
  const megabytes = sizeInBytes / (1024 * 1024);

  if (megabytes >= 1) {
    return `${megabytes.toFixed(1)} MB`;
  }

  return `${String(Math.max(1, Math.round(sizeInBytes / 1024)))} KB`;
}

/** The SHA-256 of some bytes as hex, or null where the browser cannot. */
export async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;

  if (!subtle) {
    return null;
  }

  try {
    const digest = await subtle.digest(
      "SHA-256",
      bytes as Uint8Array<ArrayBuffer>,
    );

    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  } catch {
    return null;
  }
}
