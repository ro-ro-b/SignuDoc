import { PDFDocument, PageSizes, rgb, type RGB } from "pdf-lib";

import { guestSignaturePlacement } from "../dual-tenant/draft.ts";
import { embedTextFaces, type TextFace } from "../services/pdf-fonts.ts";
import { agreementTemplates } from "./catalog.ts";
import { AgreementLibraryError, normalizeAgreementInput } from "./input.ts";

const [WIDTH, HEIGHT] = PageSizes.A4;
const MARGIN = 54;
const CONTENT_WIDTH = WIDTH - MARGIN * 2;
const BOTTOM = 71;
const BODY_SIZE = 11;
const BODY_LEADING = 16.5;
const GRAPHEMES = new Intl.Segmenter("en-AU", { granularity: "grapheme" });

function color(hex: number): RGB {
  return rgb((hex >>> 16) / 255, ((hex >>> 8) & 255) / 255, (hex & 255) / 255);
}

const WHITE = color(0xffffff);
const INK = color(0x262233);
const MUTED = color(0x575263);
const RULE = color(0xdedbe4);
const PALETTES = {
  indigo: { accent: color(0x4338a0), wash: color(0xeeecfa) },
  copper: { accent: color(0x9a4a24), wash: color(0xf9efe7) },
  forest: { accent: color(0x28614f), wash: color(0xe8f2ed) },
};

function wrappedLines(
  value: string,
  face: TextFace,
  size: number,
  width: number,
): string[] {
  const result: string[] = [];
  let current = "";
  const fits = (line: string) => face.widthOfTextAtSize(line, size) <= width;

  for (const word of value.trim().split(/ +/)) {
    const candidate = current ? `${current} ${word}` : word;
    if (fits(candidate)) {
      current = candidate;
      continue;
    }
    if (current) result.push(current);
    current = "";
    if (fits(word)) {
      current = word;
      continue;
    }
    // A single long reference, URL or unspaced CJK passage still fits the column.
    for (const { segment } of GRAPHEMES.segment(word)) {
      if (current && !fits(current + segment)) {
        result.push(current);
        current = "";
      }
      current += segment;
    }
  }
  if (current) result.push(current);
  return result;
}

export async function buildAgreementPdf(value: unknown): Promise<{
  filename: string;
  pageCount: number;
  pdf: Uint8Array;
  title: string;
}> {
  const input = normalizeAgreementInput(value);
  const template = agreementTemplates.find(
    ({ id }) => id === input.templateId,
  )!;
  const { accent, wash } = PALETTES[input.palette];
  const ledger = input.layout === "ledger";
  const editorial = input.layout === "editorial";

  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle(input.title);
  doc.setCreator("SignuDoc");
  doc.setProducer("SignuDoc");
  doc.setSubject(template.name);
  const { regular, bold } = await embedTextFaces(
    doc,
    [
      input,
      template.name,
      "From To Reference Signature Page of (continued) 0123456789",
    ],
    { bold: true },
  );

  // Replacing an unsupported character could change a name, reference or term.
  for (const [face, text] of [
    [bold, input.title],
    [regular, input.reference],
    [regular, input.from],
    [regular, input.to],
    ...input.sections.flatMap(({ heading, body }) => [
      [bold, heading] as const,
      [regular, body.replaceAll("\n", " ")] as const,
    ]),
  ] as const) {
    if (
      face
        .runs(text)
        .map((run) => run.text)
        .join("") !== text
    ) {
      throw new AgreementLibraryError(
        "The agreement contains characters the PDF fonts cannot display.",
      );
    }
  }

  let page = doc.addPage(PageSizes.A4);
  let y = HEIGHT - 66;

  function text(
    value: string,
    x: number,
    atY: number,
    size: number,
    face = regular,
    ink = INK,
  ) {
    face.drawText(page, value, { x, y: atY, size, color: ink });
  }

  function line(atY: number, x = MARGIN, width = CONTENT_WIDTH, tint = RULE) {
    page.drawLine({
      start: { x, y: atY },
      end: { x: x + width, y: atY },
      color: tint,
      thickness: 0.75,
    });
  }

  function block(
    lines: readonly string[],
    x: number,
    atY: number,
    size: number,
    leading: number,
    face = regular,
    ink = INK,
  ): number {
    for (const row of lines) {
      text(row, x, atY, size, face, ink);
      atY -= leading;
    }
    return atY;
  }

  function labelWithValue(
    label: string,
    value: string,
    x: number,
    atY: number,
    width: number,
  ): number {
    text(label, x, atY, 9, bold, accent);
    return block(wrappedLines(value, regular, 11, width), x, atY - 18, 11, 16);
  }

  if (editorial || ledger) {
    const titleSize = editorial ? 30 : 26;
    const leading = titleSize + 7;
    const rows = wrappedLines(input.title, bold, titleSize, CONTENT_WIDTH);
    const titleY = y - 34;
    const headerBottom = titleY - leading * (rows.length - 1) - 27;
    page.drawRectangle({
      x: editorial ? 30 : 0,
      y: headerBottom,
      width: editorial ? WIDTH - 60 : WIDTH,
      height: HEIGHT - headerBottom - (editorial ? 32 : 0),
      color: editorial ? wash : accent,
    });
    text(template.name, MARGIN, y, 10, bold, editorial ? accent : WHITE);
    block(
      rows,
      MARGIN,
      titleY,
      titleSize,
      leading,
      bold,
      editorial ? INK : WHITE,
    );
    y = headerBottom - 29;

    if (editorial) {
      const half = (CONTENT_WIDTH - 32) / 2;
      y =
        Math.min(
          labelWithValue("From", input.from, MARGIN, y, half),
          labelWithValue("To", input.to, MARGIN + half + 32, y, half),
        ) - 9;
      y =
        labelWithValue("Reference", input.reference, MARGIN, y, CONTENT_WIDTH) -
        13;
    } else {
      const width = CONTENT_WIDTH / 3;
      const details = [
        ["From", input.from],
        ["To", input.to],
        ["Reference", input.reference],
      ] as const;
      line(y + 14);
      y =
        Math.min(
          ...details.map(([label, value], index) =>
            labelWithValue(label, value, MARGIN + width * index, y, width - 16),
          ),
        ) - 8;
      line(y);
      y -= 35;
    }
  } else {
    const inset = MARGIN + 26;
    const width = CONTENT_WIDTH - 52;
    text(template.name, inset, y, 10, bold, accent);
    y =
      block(
        wrappedLines(input.title, bold, 27, width),
        inset,
        y - 33,
        27,
        33,
        bold,
      ) - 12;
    for (const [label, value] of [
      ["Reference", input.reference],
      ["From", input.from],
      ["To", input.to],
    ] as const) {
      text(label, inset, y, 9, bold, MUTED);
      y =
        block(
          wrappedLines(value, regular, 11, width - 78),
          inset + 78,
          y,
          11,
          16,
        ) - 4;
    }
    line(y - 3, inset, width);
    y -= 35;
  }

  function nextPage() {
    page = doc.addPage(PageSizes.A4);
    y = block(
      wrappedLines(input.title, bold, 11, CONTENT_WIDTH),
      MARGIN,
      HEIGHT - 54,
      11,
      16,
      bold,
    );
    line(y - 1, MARGIN, CONTENT_WIDTH, accent);
    y -= 28;
  }

  const inset = ledger ? 44 : editorial ? 15 : 26;
  const sectionX = MARGIN + inset;
  const sectionWidth =
    CONTENT_WIDTH - inset - (input.layout === "minimal" ? inset : 0);
  const headingSize = editorial ? 13.5 : 12;
  const headingLeading = headingSize + 5;

  for (const [index, section] of input.sections.entries()) {
    const heading = wrappedLines(
      section.heading,
      bold,
      headingSize,
      sectionWidth,
    );
    if (y - heading.length * headingLeading - 2 * BODY_LEADING < BOTTOM)
      nextPage();
    if (ledger) {
      line(y + 15);
      text(String(index + 1).padStart(2, "0"), MARGIN, y, 10, bold, accent);
    }
    if (editorial) {
      line(y + 4, MARGIN, 8, accent);
    }
    y = block(heading, sectionX, y, headingSize, headingLeading, bold) - 5;

    for (const paragraph of section.body.split("\n")) {
      if (!paragraph.trim()) {
        y -= 7;
        continue;
      }

      for (const row of wrappedLines(
        paragraph,
        regular,
        BODY_SIZE,
        sectionWidth,
      )) {
        if (y < BOTTOM) {
          nextPage();
          y =
            block(
              wrappedLines(
                `${section.heading} (continued)`,
                bold,
                10,
                sectionWidth,
              ),
              sectionX,
              y,
              10,
              14,
              bold,
              accent,
            ) - 6;
        }
        text(row, sectionX, y, BODY_SIZE);
        y -= BODY_LEADING;
      }
    }
    y -= editorial ? 17 : 20;
  }

  // Match the real tenant field's normalized top-left coordinates. The draft
  // uses this same placement on the imported PDF's last page.
  const signingField = guestSignaturePlacement(0, 1);
  const signatureX = WIDTH * signingField.x;
  const signatureTop = HEIGHT * (1 - signingField.y);
  const signatureHeight = HEIGHT * signingField.height;
  if (y < signatureTop + 36) nextPage();
  text("Signature", signatureX, signatureTop + 13, 9, bold, accent);
  page.drawRectangle({
    x: signatureX,
    y: signatureTop - signatureHeight,
    width: WIDTH * signingField.width,
    height: signatureHeight,
    borderColor: RULE,
    borderWidth: 0.75,
  });

  const pages = doc.getPages();
  const pageCount = pages.length;
  for (const [index, currentPage] of pages.entries()) {
    page = currentPage;
    line(54);
    const footer = `Page ${index + 1} of ${pageCount}`;
    text(
      footer,
      WIDTH - MARGIN - regular.widthOfTextAtSize(footer, 8),
      38,
      8,
      regular,
      MUTED,
    );
  }

  const referenceSlug = input.reference
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return {
    filename: [template.id, referenceSlug].filter(Boolean).join("-") + ".pdf",
    pageCount,
    pdf: await doc.save(),
    title: input.title,
  };
}
