import { PDFDocument, PageSizes, rgb } from "pdf-lib";

import {
  embedTextFaces,
  toDrawableText,
  type TextFace,
} from "../services/pdf-fonts.ts";

const PAGE = PageSizes.A4;
const MARGIN = 54;
const CONTENT_WIDTH = PAGE[0] - MARGIN * 2;
const MAX_ITEMS = 12;
const MAX_ITEM_CENTS = 999_999_999;
const MAX_TOTAL_CENTS = 9_999_999_999;

type QuoteItem = { description: string; cents: number };

export type QuotePdfBuildInput = {
  reference: string;
  seller: string;
  customer: string;
  items: readonly { description: string; amount: string }[];
  notes?: string;
};

type NormalizedQuoteInput = Omit<QuotePdfBuildInput, "items" | "notes"> & {
  items: QuoteItem[];
  notes?: string;
};

export class QuotePdfError extends Error {}

function assertText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string") {
    throw new QuotePdfError(`Give the quote ${label}.`);
  }

  const trimmed = value.trim();
  if (!trimmed) throw new QuotePdfError(`Give the quote ${label}.`);
  if (trimmed.length > max) {
    throw new QuotePdfError(
      `Keep the quote ${label} to ${String(max)} characters or fewer.`,
    );
  }
  return trimmed;
}

/** Parse a plain AUD decimal without rounding or floating-point arithmetic. */
export function parseAudCents(value: unknown): number {
  if (typeof value !== "string") {
    throw new QuotePdfError(
      "Give every item an AUD amount with no currency symbol.",
    );
  }

  const amount = value.trim();
  const match = /^(0|[1-9]\d{0,7})(?:\.(\d{1,2}))?$/.exec(amount);
  if (!match) {
    throw new QuotePdfError(
      "Use whole dollars or an AUD amount with up to two decimal places, without a currency symbol.",
    );
  }

  const dollars = Number(match[1]);
  const cents = Number((match[2] ?? "").padEnd(2, "0") || "0");
  const result = dollars * 100 + cents;
  if (!Number.isSafeInteger(result) || result > MAX_ITEM_CENTS) {
    throw new QuotePdfError("Each quote item must be A$9,999,999.99 or less.");
  }
  return result;
}

export function formatAud(cents: number): string {
  return `A$${Math.floor(cents / 100).toLocaleString("en-AU")}.${String(cents % 100).padStart(2, "0")}`;
}

function normalizeQuoteInput(input: QuotePdfBuildInput): NormalizedQuoteInput {
  if (
    !Array.isArray(input.items) ||
    input.items.length === 0 ||
    input.items.length > MAX_ITEMS
  ) {
    throw new QuotePdfError(
      `A quote needs between 1 and ${String(MAX_ITEMS)} items.`,
    );
  }

  let total = 0;
  const items = input.items.map((item) => {
    const normalized = {
      description: assertText(item?.description, "item description", 120),
      cents: parseAudCents(item?.amount),
    };
    total += normalized.cents;
    if (total > MAX_TOTAL_CENTS) {
      throw new QuotePdfError(
        "The quote total must be A$99,999,999.99 or less.",
      );
    }
    return normalized;
  });

  const notes = input.notes?.trim() || undefined;
  if (notes && notes.length > 500) {
    throw new QuotePdfError("Keep the quote notes to 500 characters or fewer.");
  }

  return {
    reference: assertText(input.reference, "reference", 32),
    seller: assertText(input.seller, "seller name", 80),
    customer: assertText(input.customer, "customer name", 80),
    items,
    notes,
  };
}

export function quoteBuildInputFromForm(form: FormData): QuotePdfBuildInput {
  function text(value: FormDataEntryValue | null | undefined, label: string) {
    if (typeof value !== "string") {
      throw new QuotePdfError(`Give the quote ${label} as text.`);
    }
    return value;
  }

  const descriptions = form.getAll("itemDescription");
  const amounts = form.getAll("itemAmount");
  if (descriptions.length !== amounts.length) {
    throw new QuotePdfError(
      "Give each quote item both a description and an amount.",
    );
  }
  const notes = form.get("notes");
  return {
    reference: text(form.get("reference"), "reference"),
    seller: text(form.get("seller"), "seller name"),
    customer: text(form.get("customer"), "customer name"),
    items: descriptions.map((description, index) => ({
      description: text(description, "item description"),
      amount: text(amounts[index], "item amount"),
    })),
    notes: notes === null ? undefined : text(notes, "notes"),
  };
}

function lines(
  value: string,
  font: TextFace,
  size: number,
  width: number,
): string[] {
  const result: string[] = [];
  let line = "";
  for (const word of toDrawableText(value).trim().split(/ +/)) {
    if (line && font.widthOfTextAtSize(`${line} ${word}`, size) > width) {
      result.push(line);
      line = "";
    }
    if (line) line += " ";
    for (const character of word) {
      if (line && font.widthOfTextAtSize(line + character, size) > width) {
        result.push(line);
        line = "";
      }
      line += character;
    }
  }
  if (line) result.push(line);
  return result;
}

/** A local source PDF. The agreement draft layer places the signature field on its final page. */
async function renderQuotePdf(
  input: NormalizedQuoteInput,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Quote ${input.reference}`);
  doc.setAuthor(input.seller);
  doc.setSubject(`Quote for ${input.customer}`);
  doc.setCreator("SignuDoc");

  const { regular, bold } = await embedTextFaces(
    doc,
    [
      input,
      "Quote Prepared for Description Amount (AUD) Total Notes Acceptance Accepted for Sign in the field below to accept this quote. Signature A$0123456789,. ",
    ],
    { bold: true },
  );
  for (const [face, text] of [
    [bold, input.seller],
    [bold, input.reference],
    [regular, input.customer],
    [regular, input.notes ?? ""],
    ...input.items.map(({ description }) => [regular, description] as const),
  ] as const) {
    if (
      face
        .runs(text)
        .map((run) => run.text)
        .join("") !== toDrawableText(text)
    ) {
      throw new QuotePdfError(
        "The quote contains characters the PDF font cannot display.",
      );
    }
  }
  const ink = rgb(0.11, 0.16, 0.16);
  const muted = rgb(0.31, 0.37, 0.36);
  const rule = rgb(0.8, 0.82, 0.79);
  let page = doc.addPage(PAGE);
  let y = PAGE[1] - MARGIN;

  const drawText = (
    text: string,
    x: number,
    atY: number,
    size: number,
    font = regular,
    color = ink,
  ) => font.drawText(page, text, { x, y: atY, size, color });
  const drawRule = (atY: number, thickness = 0.65) =>
    page.drawLine({
      start: { x: MARGIN, y: atY },
      end: { x: PAGE[0] - MARGIN, y: atY },
      color: rule,
      thickness,
    });
  const newDetailsPage = () => {
    page = doc.addPage(PAGE);
    y = PAGE[1] - MARGIN;
    drawText(`Quote ${input.reference}`, MARGIN, y, 12, bold);
    y -= 28;
  };
  const need = (height: number) => {
    if (y - height < MARGIN) newDetailsPage();
  };

  const sellerLines = lines(input.seller, bold, 18, CONTENT_WIDTH);
  for (const line of sellerLines) {
    drawText(line, MARGIN, y, 18, bold);
    y -= 24;
  }
  y -= 6;
  for (const line of lines(input.reference, bold, 12, CONTENT_WIDTH)) {
    drawText(line, MARGIN, y, 12, bold);
    y -= 18;
  }
  page.drawLine({
    start: { x: MARGIN, y },
    end: { x: PAGE[0] - MARGIN, y },
    color: ink,
    thickness: 1,
  });
  y -= 68;
  drawText("Quote", MARGIN, y, 34, bold);
  y -= 24;
  drawText("Prepared for", MARGIN, y, 10, regular, muted);
  y -= 28;
  for (const line of lines(input.customer, regular, 20, CONTENT_WIDTH)) {
    drawText(line, MARGIN, y, 20);
    y -= 26;
  }
  y -= 26;
  drawText("Description", MARGIN, y, 10, bold, muted);
  const amountHeader = "Amount (AUD)";
  drawText(
    amountHeader,
    PAGE[0] - MARGIN - bold.widthOfTextAtSize(amountHeader, 10),
    y,
    10,
    bold,
    muted,
  );
  y -= 12;
  drawRule(y);
  y -= 22;

  let total = 0;
  for (const item of input.items) {
    const itemLines = lines(item.description, regular, 12, CONTENT_WIDTH - 150);
    const height = Math.max(30, itemLines.length * 16 + 14);
    need(height + 6);
    const amountY = y;
    for (const line of itemLines) {
      drawText(line, MARGIN, y, 12);
      y -= 16;
    }
    const amount = formatAud(item.cents);
    drawText(
      amount,
      PAGE[0] - MARGIN - regular.widthOfTextAtSize(amount, 12),
      amountY,
      12,
    );
    y -= 4;
    drawRule(y);
    y -= 18;
    total += item.cents;
  }

  need(64);
  drawText("Total", MARGIN, y, 18, bold);
  const totalText = formatAud(total);
  drawText(
    totalText,
    PAGE[0] - MARGIN - bold.widthOfTextAtSize(totalText, 18),
    y,
    18,
    bold,
  );
  y -= 18;
  drawRule(y, 1);

  if (input.notes) {
    y -= 40;
    const noteLines = lines(input.notes, regular, 10, CONTENT_WIDTH);
    need(28 + noteLines.length * 14);
    drawText("Notes", MARGIN, y, 10, bold, muted);
    y -= 18;
    for (const line of noteLines) {
      drawText(line, MARGIN, y, 10, regular, muted);
      y -= 14;
    }
  }

  // The final page is intentionally reserved for the standard one-signer
  // field (at 84–91% from the top); no printed content sits beneath this cue.
  page = doc.addPage(PAGE);
  drawText("Acceptance", MARGIN, PAGE[1] - MARGIN, 22, bold);
  y = PAGE[1] - MARGIN - 42;
  for (const line of lines(
    `Accepted for ${input.customer}`,
    regular,
    13,
    CONTENT_WIDTH,
  )) {
    drawText(line, MARGIN, y, 13);
    y -= 18;
  }
  drawText(
    "Sign in the field below to accept this quote.",
    MARGIN,
    y - 12,
    11,
    regular,
    muted,
  );
  page.drawLine({
    start: { x: MARGIN, y: 122 },
    end: { x: MARGIN + 248, y: 122 },
    color: rule,
    thickness: 0.65,
  });
  drawText("Signature", MARGIN, 106, 10, regular, muted);

  return doc.save();
}

/**
 * Validates and renders a reusable local quote PDF. Callers receive the
 * normalized reference/customer and exact agreement title for their draft.
 */
export async function buildQuotePdf(input: QuotePdfBuildInput): Promise<{
  filename: string;
  pdf: Uint8Array;
  reference: string;
  customer: string;
  title: string;
  total: string;
}> {
  const quote = normalizeQuoteInput(input);
  const referenceFilename =
    quote.reference.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") ||
    "quote";
  return {
    filename: `quote-${referenceFilename}.pdf`,
    pdf: await renderQuotePdf(quote),
    reference: quote.reference,
    customer: quote.customer,
    title: `Quote ${quote.reference} · ${quote.customer}`,
    total: formatAud(quote.items.reduce((sum, item) => sum + item.cents, 0)),
  };
}
