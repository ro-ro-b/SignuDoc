import assert from "node:assert/strict";
import { test } from "node:test";

import {
  STATEMENT_CSV_HEADER,
  statementCsv,
  statementFileName,
} from "./export.ts";
import { buildStatement } from "./statement.ts";

const period = {
  start: Date.UTC(2026, 10, 1),
  end: Date.UTC(2026, 11, 1),
  label: "November 2026",
};
const A = {
  workspaceId: "client-a",
  name: '=HYPERLINK("https://example.test")',
};
const ACCOUNT = "0x" + "a".repeat(40);

test("the CSV lists each item with its rate, charge and exact Dual actions", () => {
  const statement = buildStatement({
    period,
    network: "sandbox",
    clients: [A],
    usage: [
      {
        key: "agreement:client-a:env-1",
        itemId: "env-1",
        usageKind: "agreement_completed",
        clientWorkspaceId: A.workspaceId,
        label: "Completed agreement",
        handle: "…env-1",
        usedAt: period.start + 1000,
        actions: [
          {
            actionId: "1".repeat(24),
            step: "issued",
            expectedAccount: ACCOUNT,
          },
          {
            actionId: "2".repeat(24),
            step: "completed",
            expectedAccount: ACCOUNT,
          },
        ],
      },
    ],
    pending: [
      {
        key: "document:client-a:req-2",
        itemId: "req-2",
        usageKind: "document_issued",
        clientWorkspaceId: A.workspaceId,
        label: "Issued document · Invoice",
        handle: "SDOC-…ABCD",
        reason: "The receipt mint is not confirmed by readback yet.",
      },
    ],
    rates: [
      {
        id: 1,
        clientWorkspaceId: null,
        usageKind: "agreement_completed",
        currency: "AUD",
        unitPriceMinor: 1250,
        unitCostMinor: 400,
        effectiveFrom: 1,
        recordedAt: 1,
      },
    ],
    fees: new Map([
      [
        "1".repeat(24),
        {
          actionId: "1".repeat(24),
          account: ACCOUNT,
          actionName: "mint",
          feeWei: "7",
          readAt: 1,
        },
      ],
    ]),
  });
  const csv = statementCsv(statement);
  assert.ok(csv.startsWith("﻿"));
  const rows = csv.slice(1).trimEnd().split("\r\n");
  assert.equal(rows[0], STATEMENT_CSV_HEADER.join(","));
  assert.equal(rows.length, 3);
  const billed = rows[1];
  assert.match(billed, /,yes,1,AUD,1250,1250,/);
  assert.match(
    billed,
    new RegExp(
      `${"1".repeat(24)} ${"2".repeat(24)},7,test DUAL base units,partial,`,
    ),
  );
  // Spreadsheet formulas are neutralised; recorded costs and margins stay out.
  assert.ok(billed.includes(`"'=HYPERLINK(""https://example.test"")"`));
  assert.equal(csv.includes("400"), false);
  assert.match(
    rows[2],
    /,no,0,,,,,,test DUAL base units,pending,Pending: The receipt mint/,
  );
  assert.equal(
    statementFileName(statement),
    "provider-statement-sandbox-2026-11.csv",
  );
});
