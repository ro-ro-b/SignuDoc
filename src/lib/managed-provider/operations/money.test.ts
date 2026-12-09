import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addMinor,
  formatBasisPoints,
  formatMinor,
  marginBasisPoints,
  multiplyMinor,
  parseMinor,
} from "./money.ts";

test("minor units format exactly, with no floating point", () => {
  assert.equal(formatMinor(0, "AUD"), "AUD 0.00");
  assert.equal(formatMinor(5, "AUD"), "AUD 0.05");
  assert.equal(formatMinor(123456789, "NZD"), "NZD 1,234,567.89");
  assert.equal(formatMinor(-1250, "EUR"), "EUR −12.50");
  // 0.1 + 0.2 style drift cannot occur: sums stay integers.
  assert.equal(formatMinor(addMinor(10, 20), "USD"), "USD 0.30");
  assert.throws(() => formatMinor(0.5, "AUD"), RangeError);
});

test("prices parse from decimal text only", () => {
  assert.equal(parseMinor("12.5"), 1250);
  assert.equal(parseMinor("12.50"), 1250);
  assert.equal(parseMinor(" 0.07 "), 7);
  assert.equal(parseMinor("1000000"), 100_000_000);
  for (const bad of [
    "1000000.01",
    "12.505",
    "-1",
    "1e3",
    "1,000",
    "0x10",
    "",
    "12.",
    ".5",
    12.5,
    null,
  ])
    assert.equal(parseMinor(bad), null, String(bad));
});

test("charges multiply whole quantities and refuse inexact results", () => {
  assert.equal(multiplyMinor(1999, 3), 5997);
  assert.throws(() => multiplyMinor(1999, 1.5), RangeError);
  assert.throws(() => multiplyMinor(1999, -1), RangeError);
  assert.throws(() => multiplyMinor(Number.MAX_SAFE_INTEGER, 2), RangeError);
  assert.throws(() => addMinor(Number.MAX_SAFE_INTEGER, 1), RangeError);
});

test("margin basis points round half away from zero", () => {
  assert.equal(marginBasisPoints(1, 3), 3333);
  assert.equal(marginBasisPoints(2, 3), 6667);
  assert.equal(marginBasisPoints(-1, 3), -3333);
  assert.equal(marginBasisPoints(1, 8), 1250);
  assert.equal(marginBasisPoints(1, 0), null);
  assert.equal(formatBasisPoints(3333), "33.33%");
  assert.equal(formatBasisPoints(-50), "−0.50%");
});
