import assert from "node:assert/strict";
import { test } from "node:test";

import {
  formatClosingBalance,
  parseClosingBalance,
  readIssue,
  statementApi,
} from "./statement-input.ts";

test("parses and formats Australian dollar amounts exactly to cents", () => {
  assert.equal(parseClosingBalance(" 8,200.05 "), 820_005);
  assert.equal(parseClosingBalance("0.1"), 10);
  assert.equal(parseClosingBalance("0"), 0);
  assert.equal(parseClosingBalance("1,000,000.00"), 100_000_000);
  assert.equal(formatClosingBalance(820_005), "A$8,200.05");
  for (const bad of ["", "8,2", "-1.00", "1e4", "1.005", "1,000,000.01"]) {
    assert.equal(parseClosingBalance(bad), null, bad);
  }
});

test("preserves a pending request and accepts only its own download endpoint for issued data", () => {
  const pending = {
    status: "pending",
    requestId: crypto.randomUUID(),
    closingBalanceCents: 820_005,
  };
  const reference = "WCD-09ABCDEF0123456789AB";
  const issued = { ...pending, reference, status: "issued" };
  assert.deepEqual(readIssue(pending), pending);
  assert.deepEqual(readIssue({ ...pending, reference }), {
    ...pending,
    reference,
  });
  assert.equal(readIssue({ ...pending, requestId: "invalid" }), null);
  assert.equal(
    readIssue({ ...issued, downloadUrl: "https://example.com" }),
    null,
  );
  assert.equal(
    readIssue({
      ...issued,
      downloadUrl: `${statementApi}/WCD-10456789AB09ABCDEF23`,
    }),
    null,
  );
  const trusted = { ...issued, downloadUrl: `${statementApi}/${reference}` };
  assert.deepEqual(readIssue(trusted), trusted);
});
