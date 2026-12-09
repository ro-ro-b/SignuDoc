export const QUOTE_TOTAL_REPLACEMENT_HEADING = "Quote total replacement";

const MONEY =
  /^(?:(?:A\$|AU\$|US\$|NZ\$|CA\$|[$£€])\s*|(?:AUD|USD|NZD|CAD|GBP|EUR)\s+)(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?$/;

export function isQuoteMoney(value: string) {
  return MONEY.test(value);
}

export function isReplacementQuoteTotal(value: string) {
  return (
    value.length <= 40 &&
    !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value) &&
    isQuoteMoney(value)
  );
}

/** This generated section is the whole change agreed to in a price-only amendment. */
export function quoteTotalReplacementTerms(quoteId: string, total: string) {
  return [
    "Quote: " + quoteId,
    "Revised total: " + total,
    "This amendment replaces only the previous quote total.",
    "All other original terms continue.",
  ];
}
