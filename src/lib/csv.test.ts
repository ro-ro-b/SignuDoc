import assert from "node:assert/strict";
import { test } from "node:test";

import { csvCell, csvLine, CSV_BYTE_ORDER_MARK } from "./csv.ts";

test("a cell a spreadsheet would run as a formula is kept as text", () => {
  for (const formula of [
    "=1+1",
    "+1",
    "-2+3",
    "@SUM(A1:A2)",
    '=HYPERLINK("http://evil.example","click")',
    "=cmd|' /C calc'!A0",
    "\t=1",
    "\r=1",
    "  =1+1",
    "\u00a0=1",
    "\u3000=1",
    "\uff1d1+1",
    "\uff0b1",
    "\uff0d1",
    "\uff20SUM(A1)",
  ]) {
    const cell = csvCell(formula);
    const unquoted = cell.startsWith('"')
      ? cell.slice(1, -1).replaceAll('""', '"')
      : cell;

    assert.ok(
      unquoted.startsWith("'"),
      `${JSON.stringify(formula)} -> ${cell}`,
    );
  }
});

test("ordinary text and numbers are left as they are", () => {
  assert.equal(csvCell("NDA - Client Bravo"), "NDA - Client Bravo");
  assert.equal(csvCell("riley@example.com"), "riley@example.com");
  assert.equal(csvCell(12), "12");
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(undefined), "");
  assert.equal(csvCell("2026-11-17T11:15:00Z"), "2026-11-17T11:15:00Z");
});

test("commas, quotes and line breaks are quoted; NUL is dropped", () => {
  assert.equal(csvCell("Smith, Jane"), '"Smith, Jane"');
  assert.equal(csvCell('The "big" one'), '"The ""big"" one"');
  assert.equal(csvCell("two\nlines"), '"two\nlines"');
  assert.equal(csvCell("a\u0000b"), "ab");
  assert.equal(csvCell('=x,"y"'), '"\'=x,""y"""');
});

test("lines end in CRLF, and the file mark is the UTF-8 byte order mark", () => {
  assert.equal(csvLine(["a", "b,c"]), 'a,"b,c"\r\n');
  assert.equal(CSV_BYTE_ORDER_MARK.codePointAt(0), 0xfeff);
});
