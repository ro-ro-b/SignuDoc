import assert from "node:assert/strict";
import { test } from "node:test";
import { labelledQuoteTotal, quoteIdFromTitle } from "./quote-version.ts";

test("matches a single quote number, including a repeated number in an amendment title", () => {
  assert.equal(quoteIdFromTitle("Amendment · Quote QS-17 (qs-17)"), "QS-17");
  assert.equal(quoteIdFromTitle("Compare QS-17 and QS-18"), null);
  assert.equal(quoteIdFromTitle("Qatar service agreement"), null);
});

test("uses the explicit PDF total, without adding lines or treating terms as prices", () => {
  assert.equal(
    labelledQuoteTotal(["Amount (AUD)", "A$900", "Total", "A$1,250"], false),
    "A$1,250",
  );
  assert.equal(
    labelledQuoteTotal(["Total A$1,250", "Revised total: A$1,850"], true),
    "A$1,850",
  );
  assert.equal(
    labelledQuoteTotal(["Increase from A$1,250 to A$1,850"], true),
    null,
  );
  assert.equal(
    labelledQuoteTotal(["Total A$1,000", "Total A$1,250"], false),
    null,
  );
  assert.equal(
    labelledQuoteTotal(["Revised total: A$1,850 plus taxes"], true),
    null,
  );
});
