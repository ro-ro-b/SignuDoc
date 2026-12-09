import { conflict } from "../../agent-outcomes/records.ts";
import { quoteTerms } from "../../document-usage/contracts.ts";
import {
  deliveredPrice,
  readablePages,
} from "../../document-usage/evidence.ts";

const months = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

function normalizeReference(text: string) {
  return text
    .normalize("NFKC")
    .replace(/\s*[\p{Pd}−]\s*/gu, "-")
    .trim()
    .toUpperCase();
}

function matchesQuoteHeading(text: string, reference: string) {
  const expected = normalizeReference(reference);
  const headings = text.split("\n").slice(0, 12).map(normalizeReference);
  const labels = headings.flatMap((line) => {
    const match =
      /^(?:QUOTE (?:REFERENCE|NUMBER|NO\.?)|REFERENCE|QUOTE #)(?:\s*[:#]\s*|\s+)(.+)$/u.exec(
        line,
      );
    return match ? [match[1].split(/\s+[/|·]\s+/u)[0]] : [];
  });
  if (labels.length) return labels.every((label) => label === expected);
  return headings.some((line) => {
    const primary = line.split(/\s+[/|·]\s+/u)[0];
    return (
      primary.replace(/^(?:(?:REVISED|UPDATED) )?QUOTE[: ]\s*/u, "") ===
      expected
    );
  });
}

function isoDate(year: string, month: string | number, day: string) {
  return `${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
}

function dateFromLabel(value: string) {
  const range =
    /^\s*\(?\s*(?:(?:to|through|or|and)\b|[-–/])\s*(?:[a-z]+day,?\s+)?\d/iu;
  const hasAlternative = (matched: string) =>
    range.test(value.slice(matched.length));
  const iso = /^(\d{4}-\d{2}-\d{2})(?![\d-])/u.exec(value);
  if (iso) return hasAlternative(iso[0]) ? null : iso[1];
  const numeric = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\d/])/u.exec(value);
  if (numeric)
    return hasAlternative(numeric[0])
      ? null
      : isoDate(numeric[3], numeric[2], numeric[1]);
  const verbal = /^(\d{1,2})\s+([a-z]+)\.?\s+(\d{4})(?!\d)/iu.exec(value);
  if (!verbal || hasAlternative(verbal[0])) return null;
  const keyword = verbal[2].toLowerCase();
  const month = months.findIndex(
    (name) => name === keyword || name.slice(0, 3) === keyword,
  );
  return month < 0 ? null : isoDate(verbal[3], month + 1, verbal[1]);
}

// Read the date from explicit, current delivery labels. An issue date, order
// cutoff or mention of a superseded guarantee is separate from this field.
function deliveryDateFromText(text: string) {
  const labels =
    /^(?:guaranteed delivery(?: date)?|delivery(?: guarantee| date| commitment)?)\s*(?:is\b\s*)?(?:(?:now\s+)?(?:guaranteed|confirmed|revised)\b\s*)?(?:[:–-]\s*|(?:by|on|for|to)\b\s*)(?:\s*(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+)?/gimu;
  const dates = new Set(
    [...text.matchAll(labels)].map((match) => {
      const after = text.slice(
        match.index + match[0].length,
        match.index + match[0].length + 100,
      );
      return dateFromLabel(after.trimStart());
    }),
  );
  const [date] = dates;
  if (dates.size !== 1 || !date) {
    throw conflict(
      "The attached PDF needs one clear delivery date, marked as the delivery date or guarantee.",
    );
  }
  return date;
}

export async function readAttachedQuoteTerms(bytes: Buffer, reference: string) {
  const pages = await readablePages(bytes);
  if (!matchesQuoteHeading(pages[0].text, reference)) {
    throw conflict(
      "The attached PDF must identify the same quote reference as the saved quote in its heading or reference field.",
    );
  }
  const text = pages.map((page) => page.text).join("\n");
  const terms = quoteTerms.safeParse({
    deliveryDate: deliveryDateFromText(text),
    ...deliveredPrice(text, reference, false, true),
  });
  if (!terms.success)
    throw conflict("The attached PDF does not state valid quote terms.");
  return terms.data;
}
