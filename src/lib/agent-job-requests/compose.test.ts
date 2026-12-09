import test from "node:test";
import assert from "node:assert/strict";
import { suggestDetails, blankRequest, deliveryDatePassed } from "./compose.ts";
test("a buyer can start with a sentence and review the seller and delivery date", () => {
  const request =
    "Ask Wattle Studio to quote on checking 100 catalogue records by Friday.";
  const d = suggestDetails(
    { ...blankRequest, request },
    new Date(2026, 10, 24, 12),
  );
  assert.equal(d.sellerName, "Wattle Studio");
  assert.equal(d.title, "Checking 100 catalogue records");
  assert.equal(d.deadline, "2026-11-27");
  assert.equal(d.request, request);
  const named = suggestDetails({
    ...d,
    sellerName: "Selected Studio",
    deadline: "2026-12-02",
    title: "Selected title",
  });
  assert.equal(named.sellerName, "Selected Studio");
  assert.equal(named.title, "Selected title");
  assert.equal(named.deadline, "2026-12-02");
});

test("delivery date preflight uses the same UTC date boundary as request issuance", () => {
  assert.equal(
    deliveryDatePassed("2026-12-01", Date.parse("2026-12-01T23:59:59.999Z")),
    false,
  );
  assert.equal(
    deliveryDatePassed("2026-12-01", Date.parse("2026-12-02T00:00:00.000Z")),
    true,
  );
  assert.equal(
    deliveryDatePassed("2026-12-02", Date.parse("2026-12-02T00:00:00.000Z")),
    false,
  );
});
