// Statement money is integer minor units (cents) of one ISO 4217 currency.
// Nothing here converts between currencies or into or out of DUAL: there is
// no exchange or settlement rate anywhere in this module, by design.

export const BILLING_CURRENCIES = [
  "AUD",
  "USD",
  "NZD",
  "CAD",
  "GBP",
  "EUR",
] as const;
export type BillingCurrency = (typeof BILLING_CURRENCIES)[number];

/** Every supported currency has two minor-unit digits. */
export const MINOR_DIGITS = 2;
/** The largest unit amount a rate may hold: 1,000,000.00. */
export const MAX_UNIT_MINOR = 100_000_000;

export function isBillingCurrency(value: unknown): value is BillingCurrency {
  return (
    typeof value === "string" &&
    (BILLING_CURRENCIES as readonly string[]).includes(value)
  );
}

function safe(value: number, what: string): number {
  if (!Number.isSafeInteger(value))
    throw new RangeError(`The ${what} is outside the exact integer range.`);
  return value;
}

export function addMinor(a: number, b: number): number {
  return safe(safe(a, "amount") + safe(b, "amount"), "sum");
}

export function multiplyMinor(unitMinor: number, quantity: number): number {
  if (!Number.isSafeInteger(quantity) || quantity < 0)
    throw new RangeError("A quantity must be a whole number of units.");
  return safe(safe(unitMinor, "unit amount") * quantity, "charge");
}

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** "AUD 1,234.56", exactly, from integer minor units. */
export function formatMinor(minor: number, currency: BillingCurrency): string {
  safe(minor, "amount");
  const negative = minor < 0;
  const magnitude = Math.abs(minor);
  const whole = Math.floor(magnitude / 100);
  const fraction = String(magnitude % 100).padStart(MINOR_DIGITS, "0");
  return `${currency} ${negative ? "−" : ""}${groupThousands(String(whole))}.${fraction}`;
}

/** "12.50" → 1250. Refuses anything but plain digits with up to two decimals. */
export function parseMinor(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) return null;
  const minor =
    Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(MINOR_DIGITS, "0"));
  return Number.isSafeInteger(minor) && minor <= MAX_UNIT_MINOR ? minor : null;
}

/**
 * Margin as integer basis points of the charge, rounded half away from zero,
 * or null when there is no charge to take a share of.
 */
export function marginBasisPoints(
  marginMinor: number,
  chargeMinor: number,
): number | null {
  if (chargeMinor <= 0) return null;
  const scaled = BigInt(safe(marginMinor, "margin")) * BigInt(10_000);
  const charge = BigInt(safe(chargeMinor, "charge"));
  const negative = scaled < BigInt(0);
  const magnitude = negative ? -scaled : scaled;
  const rounded = (magnitude * BigInt(2) + charge) / (charge * BigInt(2));
  return Number(negative ? -rounded : rounded);
}

export function formatBasisPoints(bps: number): string {
  const negative = bps < 0;
  const magnitude = Math.abs(bps);
  return `${negative ? "−" : ""}${Math.floor(magnitude / 100)}.${String(magnitude % 100).padStart(2, "0")}%`;
}
