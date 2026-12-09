import assert from "node:assert/strict";
import { test } from "node:test";

import type { FeeReadback } from "./fees.ts";
import type { ProviderRate } from "./rates.ts";
import { buildStatement, statementPeriods } from "./statement.ts";
import type { PendingUsage, UsageItem } from "./usage.ts";

const A = { workspaceId: "client-a", name: "Fictional Aster Pty Ltd" };
const B = { workspaceId: "client-b", name: "Fictional Banksia Co" };
const OWNER_A = "0x" + "a".repeat(40);
const OWNER_B = "0x" + "b".repeat(40);
const DAY = 24 * 60 * 60 * 1000;
const period = {
  start: Date.UTC(2026, 10, 1),
  end: Date.UTC(2026, 11, 1),
  label: "November 2026",
};

function rate(
  partial: Partial<ProviderRate> & Pick<ProviderRate, "id">,
): ProviderRate {
  return {
    clientWorkspaceId: null,
    usageKind: "agreement_completed",
    currency: "AUD",
    unitPriceMinor: 1500,
    unitCostMinor: null,
    effectiveFrom: period.start - DAY,
    recordedAt: period.start - DAY,
    ...partial,
  };
}

function agreement(
  client: typeof A,
  id: string,
  usedAt: number,
  actions: string[],
  account = client === A ? OWNER_A : OWNER_B,
): UsageItem {
  return {
    key: `agreement:${client.workspaceId}:${id}`,
    itemId: id,
    usageKind: "agreement_completed",
    clientWorkspaceId: client.workspaceId,
    label: "Completed agreement",
    handle: `…${id.slice(-6)}`,
    usedAt,
    actions: actions.map((actionId, index) => ({
      actionId,
      step:
        ["issued", "first_signed", "second_signed", "completed"][index] ??
        "completed",
      expectedAccount: account,
    })),
  };
}

function fee(actionId: string, feeWei: string, account = OWNER_A): FeeReadback {
  return {
    actionId,
    account,
    actionName: "update",
    feeWei,
    readAt: period.start,
  };
}

const action = (n: number) => n.toString(16).padStart(24, "0");

test("each confirmed item and each Dual action counts once, even when replayed", () => {
  const first = agreement(A, "env-000001", period.start + DAY, [
    action(1),
    action(2),
  ]);
  const statement = buildStatement({
    period,
    network: "sandbox",
    clients: [A, B],
    usage: [
      first,
      { ...first },
      agreement(A, "env-000002", period.start + 2 * DAY, [
        action(2),
        action(3),
      ]),
    ],
    pending: [],
    rates: [rate({ id: 1 })],
    fees: new Map([
      [action(1), fee(action(1), "10")],
      [action(2), fee(action(2), "20")],
      [action(3), fee(action(3), "30")],
    ]),
  });
  assert.equal(statement.lines.length, 1);
  const [line] = statement.lines;
  assert.equal(line.quantity, 2);
  assert.equal(line.chargeMinor, 3000);
  assert.deepEqual(statement.duplicates, { items: 1, actions: 1 });
  assert.equal(statement.fees.reconciledWei, "60");
  assert.equal(statement.fees.reconciled, 3);
  assert.deepEqual(
    line.items.flatMap(({ actions }) =>
      actions.map(({ actionId }) => actionId),
    ),
    [action(1), action(2), action(3)],
  );
});

test("rates apply by effective time, with a client override over the default", () => {
  const midMonth = period.start + 15 * DAY;
  const rates = [
    rate({ id: 1, unitPriceMinor: 1000 }),
    rate({ id: 2, unitPriceMinor: 1200, effectiveFrom: midMonth }),
    rate({ id: 3, clientWorkspaceId: B.workspaceId, unitPriceMinor: 900 }),
    rate({ id: 4, usageKind: "document_issued", unitPriceMinor: 250 }),
  ];
  const statement = buildStatement({
    period,
    network: "sandbox",
    clients: [A, B],
    usage: [
      agreement(A, "env-a1", period.start + DAY, []),
      agreement(A, "env-a2", midMonth - 1, []),
      agreement(A, "env-a3", midMonth, []),
      agreement(B, "env-b1", midMonth + DAY, []),
    ],
    pending: [],
    rates,
    fees: new Map(),
  });
  const lines = statement.lines.map((line) => [
    line.clientName,
    line.rate?.id,
    line.quantity,
    line.chargeMinor,
  ]);
  assert.deepEqual(lines, [
    [A.name, 1, 2, 2000],
    [A.name, 2, 1, 1200],
    [B.name, 3, 1, 900],
  ]);
  assert.deepEqual(
    statement.totals.map(({ currency, chargeMinor, quantity }) => [
      currency,
      chargeMinor,
      quantity,
    ]),
    [["AUD", 4100, 4]],
  );
});

test("usage without a rate is counted but carries no charge", () => {
  const statement = buildStatement({
    period,
    network: "sandbox",
    clients: [A],
    usage: [agreement(A, "env-a1", period.start + DAY, [])],
    pending: [],
    rates: [rate({ id: 1, effectiveFrom: period.start + 2 * DAY })],
    fees: new Map(),
  });
  assert.equal(statement.unratedQuantity, 1);
  assert.equal(statement.lines[0].rate, null);
  assert.equal(statement.lines[0].chargeMinor, null);
  assert.deepEqual(statement.totals, []);
});

test("currencies are totalled separately and never converted", () => {
  const statement = buildStatement({
    period,
    network: "sandbox",
    clients: [A, B],
    usage: [
      agreement(A, "env-a1", period.start + DAY, []),
      agreement(B, "env-b1", period.start + DAY, []),
    ],
    pending: [],
    rates: [
      rate({
        id: 1,
        clientWorkspaceId: A.workspaceId,
        currency: "AUD",
        unitPriceMinor: 1000,
      }),
      rate({
        id: 2,
        clientWorkspaceId: B.workspaceId,
        currency: "NZD",
        unitPriceMinor: 1100,
      }),
    ],
    fees: new Map(),
  });
  assert.deepEqual(
    statement.totals.map(({ currency, chargeMinor }) => [
      currency,
      chargeMinor,
    ]),
    [
      ["AUD", 1000],
      ["NZD", 1100],
    ],
  );
});

test("pending and mismatched fees are visible and never counted", () => {
  const statement = buildStatement({
    period,
    network: "sandbox",
    clients: [A],
    usage: [
      agreement(A, "env-a1", period.start + DAY, [
        action(1),
        action(2),
        action(3),
      ]),
    ],
    pending: [
      {
        key: "agreement:client-a:env-held",
        itemId: "env-held",
        usageKind: "agreement_completed",
        clientWorkspaceId: A.workspaceId,
        label: "Completed agreement",
        handle: "…held",
        reason: "Signed; Dual has not confirmed the completion yet.",
      } satisfies PendingUsage,
    ],
    rates: [rate({ id: 1 })],
    fees: new Map([
      [action(1), fee(action(1), "100")],
      [action(2), fee(action(2), "999", "0x" + "c".repeat(40))],
    ]),
  });
  const [line] = statement.lines;
  assert.deepEqual(
    line.items[0].actions.map(({ status, feeWei }) => [status, feeWei]),
    [
      ["reconciled", "100"],
      ["mismatch", null],
      ["pending", null],
    ],
  );
  assert.deepEqual(statement.fees, {
    reconciledWei: "100",
    reconciled: 1,
    pending: 1,
    mismatch: 1,
  });
  assert.equal(line.quantity, 1);
  assert.equal(statement.pending.length, 1);
});

test("a Sandbox margin uses only the recorded cost; test DUAL is never money", () => {
  const statement = buildStatement({
    period,
    network: "sandbox",
    clients: [A],
    usage: [
      agreement(A, "env-a1", period.start + DAY, [action(1)]),
      agreement(A, "env-a2", period.start + DAY, [action(2)]),
      agreement(A, "env-a3", period.start + DAY, [action(3)]),
    ],
    pending: [],
    rates: [rate({ id: 1, unitPriceMinor: 1000, unitCostMinor: 333 })],
    fees: new Map([[action(1), fee(action(1), "10000000000000000")]]),
  });
  const [line] = statement.lines;
  assert.equal(line.chargeMinor, 3000);
  assert.equal(line.costMinor, 999);
  assert.equal(line.marginMinor, 2001);
  assert.equal(line.marginBps, 6670);
  assert.match(line.marginNote, /no monetary value/);
  assert.equal(statement.totals[0].marginMinor, 2001);
});

test("a Mainnet margin is withheld while Dual fees have no recorded money value", () => {
  const input = {
    period,
    network: "mainnet" as const,
    clients: [A],
    pending: [],
    rates: [rate({ id: 1, unitPriceMinor: 1000, unitCostMinor: 100 })],
  };
  const withFee = buildStatement({
    ...input,
    usage: [agreement(A, "env-a1", period.start + DAY, [action(1)])],
    fees: new Map([[action(1), fee(action(1), "5")]]),
  });
  assert.equal(withFee.lines[0].chargeMinor, 1000);
  assert.equal(withFee.lines[0].marginMinor, null);
  assert.match(withFee.lines[0].marginNote, /known only in DUAL/);
  assert.equal(withFee.totals[0].marginMinor, null);
  assert.match(withFee.totals[0].note ?? "", /no known cost/);
  const pendingFee = buildStatement({
    ...input,
    usage: [agreement(A, "env-a1", period.start + DAY, [action(1)])],
    fees: new Map(),
  });
  assert.equal(pendingFee.lines[0].marginMinor, null);
  const noCost = buildStatement({
    ...input,
    network: "sandbox",
    rates: [rate({ id: 1, unitPriceMinor: 1000 })],
    usage: [agreement(A, "env-a1", period.start + DAY, [])],
    fees: new Map(),
  });
  assert.equal(noCost.lines[0].marginMinor, null);
  assert.match(noCost.lines[0].marginNote, /No unit cost/);
});

test("items outside the period or for clients outside the scope are left out", () => {
  const statement = buildStatement({
    period,
    network: "sandbox",
    clients: [A],
    usage: [
      agreement(A, "env-start", period.start, []),
      agreement(A, "env-end", period.end, []),
      agreement(A, "env-before", period.start - 1, []),
      agreement(B, "env-other", period.start + DAY, []),
    ],
    pending: [
      {
        key: "agreement:client-b:env-x",
        itemId: "env-x",
        usageKind: "agreement_completed",
        clientWorkspaceId: B.workspaceId,
        label: "Completed agreement",
        handle: "…env-x",
        reason: "pending",
      },
    ],
    rates: [rate({ id: 1 })],
    fees: new Map(),
  });
  assert.deepEqual(
    statement.lines.flatMap(({ items }) => items.map(({ itemId }) => itemId)),
    ["env-start"],
  );
  assert.deepEqual(statement.pending, []);
});

test("statement periods are UTC calendar months", () => {
  const { current, previous } = statementPeriods(Date.UTC(2026, 0, 15, 12));
  assert.equal(
    new Date(current.start).toISOString(),
    "2026-01-01T00:00:00.000Z",
  );
  assert.equal(new Date(current.end).toISOString(), "2026-02-01T00:00:00.000Z");
  assert.equal(
    new Date(previous.start).toISOString(),
    "2025-12-01T00:00:00.000Z",
  );
  assert.equal(previous.end, current.start);
});
