import assert from "node:assert/strict";
import { test } from "node:test";

import type { TenantTransport } from "../../dual-tenant/client.ts";
import { readActionFee, readbackFees } from "./fees.ts";

const ACCOUNT = "0x" + "a".repeat(40);
const id = (n: number) => n.toString(16).padStart(24, "0");

/** A stand-in Dual that answers public action-log reads from a table. */
function standIn(
  answers: Record<string, unknown>,
  network: "sandbox" | "mainnet" = "sandbox",
) {
  const requests: URL[] = [];
  const transport: TenantTransport = {
    bases: {
      identity: "https://identity.dual.example.test",
      sandbox: "https://sandbox.dual.example.test",
      mainnet: "https://mainnet.dual.example.test",
      network,
    },
    sleep: async () => undefined,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push(url);
      assert.equal(init?.method ?? "GET", "GET");
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      const answer = answers[url.searchParams.get("id") ?? ""];
      return answer === undefined
        ? new Response("{}", { status: 404 })
        : Response.json(answer);
    },
  };
  return { transport, requests };
}

const entry = (actionId: string, extra: Record<string, unknown> = {}) => ({
  action_logs: [
    {
      id: actionId,
      account: ACCOUNT,
      name: "mint",
      status: "completed",
      total_fee_wei: "10000000000000000",
      ...extra,
    },
  ],
});

test("a fee is kept only for one exact, completed action that states it", async () => {
  const { transport, requests } = standIn({
    [id(1)]: entry(id(1)),
    [id(2)]: entry(id(2), { status: "pending" }),
    [id(3)]: entry(id(3), { total_fee_wei: undefined }),
    [id(4)]: entry(id(5)),
    [id(6)]: {
      action_logs: [entry(id(6)).action_logs[0], entry(id(6)).action_logs[0]],
    },
  });
  assert.deepEqual(await readActionFee(transport, id(1), 1), {
    actionId: id(1),
    account: ACCOUNT,
    actionName: "mint",
    feeWei: "10000000000000000",
    readAt: 1,
  });
  for (const n of [2, 3, 4, 6, 7])
    assert.equal(await readActionFee(transport, id(n), 1), null);
  assert.equal(await readActionFee(transport, "not an id!", 1), null);
  assert.ok(requests.every((url) => url.pathname === "/public/action-logs"));
  assert.ok(
    requests.every((url) => url.origin === "https://sandbox.dual.example.test"),
  );
});

test("readback stays within its budget and never reads another network", async () => {
  const answers = Object.fromEntries(
    Array.from({ length: 10 }, (_, n) => [id(n + 1), entry(id(n + 1))]),
  );
  const { transport, requests } = standIn(answers);
  const ids = Object.keys(answers);
  const result = await readbackFees(transport, "sandbox", ids, () => 0, {
    maxActions: 4,
    concurrency: 2,
    budgetMs: 1000,
    timeoutMs: 500,
  });
  assert.equal(result.confirmed.length, 4);
  assert.equal(result.unread.length, 6);
  assert.equal(requests.length, 4);

  const wrong = standIn(answers);
  const refused = await readbackFees(wrong.transport, "mainnet", ids, () => 0);
  assert.equal(refused.confirmed.length, 0);
  assert.equal(refused.unread.length, 10);
  assert.equal(wrong.requests.length, 0);

  let clock = 0;
  const late = standIn(answers);
  const expired = await readbackFees(
    late.transport,
    "sandbox",
    ids,
    () => (clock += 600),
    {
      maxActions: 10,
      concurrency: 1,
      budgetMs: 1000,
      timeoutMs: 500,
    },
  );
  assert.ok(expired.confirmed.length < 10);
  assert.equal(expired.confirmed.length + expired.unread.length, 10);
});

test("unavailable fees do not block a later batch on subsequent refreshes", async () => {
  const ids = Array.from({ length: 8 }, (_, index) => id(index + 1));
  const available = ids.slice(4);
  const { transport, requests } = standIn(
    Object.fromEntries(
      available.map((actionId) => [actionId, entry(actionId)]),
    ),
  );
  const budget = {
    maxActions: 4,
    concurrency: 1,
    budgetMs: 1000,
    timeoutMs: 500,
  };

  const first = await readbackFees(transport, "sandbox", ids, () => 0, budget);
  const later = await readbackFees(
    transport,
    "sandbox",
    ids,
    () => 10_000,
    budget,
  );

  assert.deepEqual(first.confirmed, []);
  assert.deepEqual(
    later.confirmed.map(({ actionId }) => actionId),
    available,
  );
  assert.deepEqual(later.unread, ids.slice(0, 4));
  assert.equal(requests.length, 8);
});
