import { checkLogoUpload, BrandLogoError } from "../brand-logo.ts";
import { readJpegDimensions } from "../services/thumbnails.ts";
import { PDFDocument, rgb } from "pdf-lib";
import {
  buildBrandPalette,
  DEFAULT_BRAND_COLOR,
  normalizeBrandColor,
} from "../brand-color.ts";
import { buildPacketFileName, cleanPacketText } from "../pdf-packet-text.ts";
import {
  combinePdfPacket,
  inspectPacketSource,
  PacketCombineError,
  signedPdfMessage,
  type PacketPart,
} from "../pdf-packet.ts";
import { embedTextFaces, type TextFace } from "../services/pdf-fonts.ts";
import {
  MAX_PACKET_DOCUMENTS,
  MAX_UPLOAD_SIZE_BYTES,
} from "../types/domain.ts";
import { sha256Hex } from "./snapshot.ts";
import { TenantError } from "./protocol.ts";
import {
  readDocumentPackage,
  type WorkspaceDocumentPackage,
} from "./package-proof.ts";

type Brand = WorkspaceDocumentPackage["brand"];
type Sources = WorkspaceDocumentPackage["documents"];
const invalid = (message: string) =>
  new TenantError("invalid_request", message, 400);
function fit(face: TextFace, text: string, size: number, maxWidth: number) {
  if (face.widthOfTextAtSize(text, size) <= maxWidth) return text;
  const chars = Array.from(text);
  while (
    chars.length &&
    face.widthOfTextAtSize(chars.join("") + "…", size) > maxWidth
  )
    chars.pop();
  return chars.join("") + "…";
}

type CoverLogo = { bytes: Uint8Array; kind: "image/png" | "image/jpeg" };
async function readCoverLogo(
  file: File | null | undefined,
): Promise<CoverLogo | undefined> {
  if (!file) return undefined;
  const bytes = new Uint8Array(await file.arrayBuffer());
  let kind;
  try {
    kind = checkLogoUpload(bytes);
  } catch (error) {
    if (error instanceof BrandLogoError) throw invalid(error.message);
    throw error;
  }
  if (kind === "image/webp")
    throw invalid("Choose a PNG or JPEG for the PDF cover.");
  const dimensions =
    kind === "image/jpeg"
      ? readJpegDimensions(bytes)
      : bytes.length >= 24 &&
          Buffer.from(bytes.subarray(12, 16)).toString("ascii") === "IHDR"
        ? {
            width: Buffer.from(bytes.subarray(16, 24)).readUInt32BE(0),
            height: Buffer.from(bytes.subarray(16, 24)).readUInt32BE(4),
          }
        : null;
  if (
    !dimensions ||
    dimensions.width < 1 ||
    dimensions.height < 1 ||
    dimensions.width > 2048 ||
    dimensions.height > 2048
  )
    throw invalid("Choose a readable logo up to 2,048 pixels on each side.");
  return { bytes, kind };
}

async function makeCover(brand: Brand, documents: Sources, logo?: CoverLogo) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);

  const faces = await embedTextFaces(
    pdf,
    [brand.workspace, brand.title, documents, "Pages Contents 0123456789–…"],
    { bold: true },
  );
  const accent = buildBrandPalette(brand.color)!.accent;
  const ink = rgb(0.1, 0.12, 0.16);
  const color = rgb(
    ...([1, 3, 5].map(
      (i) => Number.parseInt(accent.slice(i, i + 2), 16) / 255,
    ) as [number, number, number]),
  );
  page.drawRectangle({ x: 0, y: 782, width: 612, height: 10, color });
  let brandX = 46;
  if (logo) {
    try {
      const image = await (logo.kind === "image/png"
        ? pdf.embedPng(logo.bytes)
        : pdf.embedJpg(logo.bytes));
      const size = image.scaleToFit(68, 50);
      page.drawImage(image, { x: 46, y: 728 - size.height / 2, ...size });
      brandX += size.width + 15;
    } catch {
      throw invalid("The cover logo could not be read as a PDF image.");
    }
  }
  faces.bold.drawText(
    page,
    fit(faces.bold, brand.workspace, 17, 566 - brandX),
    {
      x: brandX,
      y: 721,
      size: 17,
      color,
    },
  );
  faces.bold.drawText(page, fit(faces.bold, brand.title, 29, 520), {
    x: 46,
    y: 658,
    size: 29,
    color: ink,
  });
  faces.regular.drawText(page, "Contents", {
    x: 46,
    y: 599,
    size: 12,
    color: ink,
  });
  faces.regular.drawText(page, "Pages", {
    x: 520,
    y: 599,
    size: 12,
    color: ink,
  });
  const spacing = Math.min(39, 530 / documents.length);
  for (const [index, item] of documents.entries()) {
    const y = 566 - spacing * index;
    page.drawLine({
      start: { x: 46, y: y + 16 },
      end: { x: 566, y: y + 16 },
      color: rgb(0.84, 0.85, 0.88),
      thickness: 0.6,
    });
    faces.regular.drawText(page, fit(faces.regular, item.filename, 11, 437), {
      x: 46,
      y,
      size: 11,
      color: ink,
    });
    const span =
      item.first_page === item.last_page
        ? String(item.first_page)
        : item.first_page + "–" + item.last_page;
    faces.bold.drawText(page, span, {
      x: 565 - faces.bold.widthOfTextAtSize(span, 11),
      y,
      size: 11,
      color: ink,
    });
  }
  return pdf.save();
}

/** Accepted originals only. Filenames, order, original and combined digests are computed here. */
export async function assembleWorkspacePackage(
  files: File[],
  input: {
    workspace: string;
    title: unknown;
    color: unknown;
    logo?: File | null;
  },
) {
  const color = normalizeBrandColor(input.color ?? DEFAULT_BRAND_COLOR);
  const title =
    typeof input.title === "string" ? cleanPacketText(input.title) : "";
  if (!title || title.length > 160 || !color)
    throw invalid("Give the package cover a title and choose a color.");
  if (files.length < 2 || files.length > MAX_PACKET_DOCUMENTS)
    throw invalid(`Choose 2 to ${MAX_PACKET_DOCUMENTS} PDFs for a package.`);
  if (files.reduce((sum, f) => sum + f.size, 0) > MAX_UPLOAD_SIZE_BYTES)
    throw invalid("The package exceeds the upload limit.");
  const documents: Sources = [],
    parts: PacketPart[] = [];
  let first = 2;
  for (const file of files) {
    const filename = cleanPacketText(file.name);
    if (!filename || filename.length > 255)
      throw invalid("Give every PDF a filename of up to 255 characters.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const source = await inspectPacketSource({
      bytes,
      filename,
      contentType: file.type,
      requireStaticPages: true,
    });
    if (!source.ok) throw invalid(filename + " — " + source.problem.message);
    if (source.signed) throw invalid(filename + " — " + signedPdfMessage());
    documents.push({
      filename,
      original_sha256: sha256Hex(bytes),
      size_bytes: bytes.length,
      first_page: first,
      last_page: first + source.pageCount - 1,
    });
    parts.push({
      bytes,
      name: filename,
      pages: Array.from({ length: source.pageCount }, (_, i) => i + 1),
    });
    first += source.pageCount;
  }
  const logo = await readCoverLogo(input.logo);
  const brand = {
    workspace: cleanPacketText(input.workspace),
    title,
    color,
    ...(logo ? { logo_sha256: sha256Hex(logo.bytes) } : {}),
  };
  const cover = await makeCover(brand, documents, logo);
  try {
    const combined = await combinePdfPacket(
      [{ bytes: cover, name: "Contents", pages: [1] }, ...parts],
      { title },
    );
    const sourceHash = sha256Hex(combined.bytes);
    const documentPackage = readDocumentPackage(
      { version: 1, brand, documents, combined_sha256: sourceHash },
      sourceHash,
      combined.pageCount,
    )!;
    return {
      pdf: combined.bytes,
      filename: buildPacketFileName(documents.map((d) => d.filename)),
      documentPackage,
    };
  } catch (error) {
    if (error instanceof PacketCombineError) throw invalid(error.message);
    throw error;
  }
}
