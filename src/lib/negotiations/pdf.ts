import { PDFDocument, rgb } from "pdf-lib";
import { embedTextFaces, type TextFace } from "../services/pdf-fonts.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import type { Clause } from "./terms.ts";

export async function renderWorkOrder(input: {
  title: string;
  guest: string;
  clauses: Clause[];
  revision: number;
  termsHash: string;
}) {
  return renderTermsPdf({
    ...input,
    footer: `Work order · Version ${input.revision} · ${input.termsHash.slice(0, 16)}`,
  });
}

export async function renderTermsPdf(input: {
  title: string;
  guest?: string;
  clauses: Clause[];
  footer: string;
  signatureSheet?: boolean;
}) {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.setTitle(input.title);
  pdf.setProducer("SignuDoc");
  const footer = input.footer;
  const fonts = await embedTextFaces(pdf, [
    input.title,
    input.guest,
    input.clauses,
    footer,
    "Prepared for signature by",
  ]);
  let page = pdf.addPage([612, 792]),
    y = 725;
  const ink = rgb(0.12, 0.15, 0.2),
    muted = rgb(0.32, 0.37, 0.43);
  function line(text: string, face: TextFace, size: number, heading = false) {
    if (y < 160) {
      page = pdf.addPage([612, 792]);
      y = 725;
    }
    face.drawText(page, text, { size, x: 52, y, color: heading ? muted : ink });
    y -= size + 6;
  }
  function paragraph(
    text: string,
    face: TextFace,
    size: number,
    heading = false,
  ) {
    for (const para of text.split("\n")) {
      if (
        face
          .runs(para)
          .map((r) => r.text)
          .join("") !== para
      )
        throw new TenantError(
          "invalid_request",
          "The PDF cannot reproduce one of the characters in these terms. Update the text before sharing.",
          400,
        );
      let row = "";
      for (const word of para.split(" ")) {
        const next = row ? row + " " + word : word;
        if (face.widthOfTextAtSize(next, size) <= 508) {
          row = next;
          continue;
        }
        if (row) line(row, face, size, heading);
        row = "";
        for (const ch of word) {
          if (row && face.widthOfTextAtSize(row + ch, size) > 508) {
            line(row, face, size, heading);
            row = "";
          }
          row += ch;
        }
      }
      line(row, face, size, heading);
    }
  }
  paragraph(input.title, fonts.bold, 22);
  y -= 12;
  for (const clause of input.clauses) {
    if (y < 208) {
      page = pdf.addPage([612, 792]);
      y = 725;
    }
    paragraph(clause.title, fonts.bold, 13, true);
    paragraph(clause.text, fonts.regular, 11);
    y -= 14;
  }
  if (input.guest !== undefined)
    paragraph(
      "Prepared for signature by " + input.guest,
      fonts.regular,
      10,
      true,
    );
  if (input.signatureSheet) {
    page = pdf.addPage([612, 792]);
    fonts.bold.drawText(page, "Signatures", {
      size: 20,
      x: 52,
      y: 725,
      color: ink,
    });
  }
  for (const sheet of pdf.getPages())
    fonts.regular.drawText(sheet, footer, {
      x: 52,
      y: 32,
      size: 8,
      color: muted,
    });
  return Buffer.from(await pdf.save());
}
