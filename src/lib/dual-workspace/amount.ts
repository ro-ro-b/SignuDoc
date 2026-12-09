import { BASE_UNITS_PATTERN, DUAL_DECIMALS } from "./protocol.ts";

// BigInt() rather than literals: the project compiles for ES2017.
const ZERO = BigInt(0);

// Dual sends balances and fees as integer strings in base units (18
// decimals). The default display is exact and drops trailing fractional zeros.

export type DisplayAmount = {
  /** The integer string Dual sent, unchanged. */
  baseUnits: string;
  /** "10,000" or "9,999.99981234", exact. */
  display: string;
  negative: boolean;
  zero: boolean;
};

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function isBaseUnits(value: unknown): value is string {
  return typeof value === "string" && BASE_UNITS_PATTERN.test(value);
}

/** Formats base units exactly. Throws on anything that is not an integer string. */
export function formatBaseUnits(
  value: string,
  decimals: number = DUAL_DECIMALS,
): string {
  if (!isBaseUnits(value)) {
    throw new TypeError("Not an amount in base units.");
  }

  const negative = value.startsWith("-");
  const magnitude = BigInt(negative ? value.slice(1) : value);
  const scale = BigInt(10) ** BigInt(decimals);
  const whole = magnitude / scale;
  const fraction = (magnitude % scale)
    .toString()
    .padStart(decimals, "0")
    .replace(/0+$/, "");
  const text = `${groupThousands(whole.toString())}${fraction ? `.${fraction}` : ""}`;

  return negative && magnitude !== ZERO ? `-${text}` : text;
}

/** Format hundredths directly from integer base units, without losing a fractional fee. */
export function formatRoundedAmount(
  value: string,
  rounding: "nearest" | "up",
  fixedDecimals = false,
): string {
  if (!isBaseUnits(value)) throw new TypeError("Not an amount in base units.");
  const units = BigInt(value);
  const step = BigInt(10) ** BigInt(DUAL_DECIMALS - 2);
  let hundredths = units / step;
  const remainder = units % step;
  if (rounding === "up") {
    if (remainder > ZERO) hundredths += BigInt(1);
  } else {
    const halfStep = step / BigInt(2);
    if (remainder >= halfStep) hundredths += BigInt(1);
    if (remainder <= -halfStep) hundredths -= BigInt(1);
  }
  const rounded = formatBaseUnits(hundredths.toString(), 2);
  if (!fixedDecimals) return rounded;
  const [whole, fraction = ""] = rounded.split(".");
  return whole + "." + fraction.padEnd(2, "0");
}

export function displayAmount(value: string): DisplayAmount {
  const display = formatBaseUnits(value);
  const magnitude = BigInt(value.startsWith("-") ? value.slice(1) : value);

  return {
    baseUnits: value,
    display,
    negative: value.startsWith("-") && magnitude !== ZERO,
    zero: magnitude === ZERO,
  };
}

export function compareBaseUnits(a: string, b: string): -1 | 0 | 1 {
  if (!isBaseUnits(a) || !isBaseUnits(b)) {
    throw new TypeError("Not an amount in base units.");
  }

  const difference = BigInt(a) - BigInt(b);

  return difference === ZERO ? 0 : difference > ZERO ? 1 : -1;
}

/** a - b, exactly, as base units. */
export function differenceBaseUnits(a: string, b: string): string {
  if (!isBaseUnits(a) || !isBaseUnits(b)) {
    throw new TypeError("Not an amount in base units.");
  }

  return (BigInt(a) - BigInt(b)).toString();
}
