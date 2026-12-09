import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compareBaseUnits,
  differenceBaseUnits,
  displayAmount,
  formatBaseUnits,
  formatRoundedAmount,
} from "./amount.ts";

test("base units are shown exactly, with no rounding and no float", () => {
  assert.equal(formatBaseUnits("10000000000000000000000"), "10,000");
  assert.equal(formatBaseUnits("0"), "0");
  assert.equal(formatBaseUnits("1"), "0.000000000000000001");
  assert.equal(formatBaseUnits("9999999812345000000000"), "9,999.999812345");
  // More digits than a double can hold, kept to the last one.
  assert.equal(
    formatBaseUnits("123456789012345678901234567890"),
    "123,456,789,012.34567890123456789",
  );
  assert.equal(formatBaseUnits("-10000000000000000"), "-0.01");
  assert.equal(formatBaseUnits("-0"), "0");
});

test("dashboard balances round to hundredths without losing precision", () => {
  assert.equal(formatRoundedAmount("9800810426410092995657", "nearest"), "9,800.81");
  assert.equal(formatRoundedAmount("999995000000000000000", "nearest"), "1,000");
  assert.equal(formatRoundedAmount("-5000000000000000", "nearest"), "-0.01");
  assert.equal(formatRoundedAmount("1", "nearest"), "0");
  assert.equal(
    formatRoundedAmount("9007199254740993123450000000000000", "nearest"),
    "9,007,199,254,740,993.12",
  );
});

test("the Activity page displays settled fees to exactly two decimal places", () => {
  const fee = (units: string) => formatRoundedAmount(units, "nearest", true);
  assert.equal(fee("11294394027524438329"), "11.29");
  assert.equal(fee("5525411366876264551"), "5.53");
  assert.equal(fee("11300000000000000000"), "11.30");
  assert.equal(fee("999995000000000000000"), "1,000.00");
  assert.equal(fee("0"), "0.00");
});

test("anything that is not an integer string is refused", () => {
  for (const value of ["", "1.5", "1e21", " 1", "0x10", "abc", "--1"]) {
    assert.throws(() => formatBaseUnits(value), TypeError, value);
  }
});

test("display amounts keep Dual's string and say whether it is zero", () => {
  assert.deepEqual(displayAmount("0"), {
    baseUnits: "0",
    display: "0",
    negative: false,
    zero: true,
  });
  assert.deepEqual(displayAmount("-5"), {
    baseUnits: "-5",
    display: "-0.000000000000000005",
    negative: true,
    zero: false,
  });
});

test("amounts compare and subtract exactly", () => {
  assert.equal(
    compareBaseUnits("10000000000000000000001", "10000000000000000000000"),
    1,
  );
  assert.equal(compareBaseUnits("5", "5"), 0);
  assert.equal(compareBaseUnits("-1", "0"), -1);
  assert.equal(
    differenceBaseUnits("10000000000000000000000", "9990000000000000000000"),
    "10000000000000000000",
  );
});

test("activity fees round up to hundredths from exact base units", () => {
  assert.equal(formatRoundedAmount("5180139345748401069", "up"), "5.19");
  assert.equal(formatRoundedAmount("5180000000000000000", "up"), "5.18");
  assert.equal(formatRoundedAmount("1", "up"), "0.01");
  assert.equal(formatRoundedAmount("0", "up"), "0");
  assert.equal(formatRoundedAmount("-5180139345748401069", "up"), "-5.18");
  assert.equal(formatRoundedAmount("999999999999999999999", "up"), "1,000");
});
