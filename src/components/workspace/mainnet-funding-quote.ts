import { isBaseUnits } from "../../lib/dual-workspace/amount.ts";
import { isMainnetCardCheckoutUrl } from "../../lib/dual-workspace/card-checkout.ts";

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  currencyDisplay: "code",
});

export function formatFundingDollars(cents: number): string {
  return usd.format(cents / 100);
}

export const fundingPresets = [10, 50, 100, 500];

export function isFundingAmountCents(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1_000 &&
    value <= 100_000
  );
}

export type CardFundingQuote = {
  checkoutUrl: string;
  dualAmountWei: string;
  expiresAt: number;
  feeUsdCents: number;
  id: string;
  organizationId: string;
  usdAmountCents: number;
};

export function fundingAmountCents(input: string): number | null {
  const match = /^(\d{1,4})(?:\.(\d{1,2}))?$/.exec(input.trim());
  if (!match) return null;
  const cents =
    Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return isFundingAmountCents(cents) ? cents : null;
}

export function readCardFundingQuote(
  input: unknown,
  organizationId: string,
  usdAmountCents: number,
): CardFundingQuote | null {
  if (typeof input !== "object" || input === null) return null;
  const quote = input as Partial<CardFundingQuote>;
  return typeof quote.id === "string" &&
    quote.id.length > 0 &&
    quote.organizationId === organizationId &&
    quote.usdAmountCents === usdAmountCents &&
    typeof quote.feeUsdCents === "number" &&
    Number.isSafeInteger(quote.feeUsdCents) &&
    quote.feeUsdCents >= 0 &&
    isBaseUnits(quote.dualAmountWei) &&
    BigInt(quote.dualAmountWei) > BigInt(0) &&
    typeof quote.expiresAt === "number" &&
    Number.isSafeInteger(quote.expiresAt) &&
    quote.expiresAt > 0 &&
    quote.expiresAt <= 8_640_000_000_000_000 &&
    isMainnetCardCheckoutUrl(quote.checkoutUrl)
    ? (quote as CardFundingQuote)
    : null;
}
