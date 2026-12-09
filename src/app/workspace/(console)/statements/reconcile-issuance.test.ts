import assert from "node:assert/strict";
import { test } from "node:test";

import { reconcileStatementIssue } from "./reconcile-issuance.ts";
import { statementApi, type StatementIssue } from "./statement-input.ts";

const input = { requestId: crypto.randomUUID(), closingBalanceCents: 820_005 };
const initial = { ...input, status: "pending" } as const;
const reference = "WCD-09ABCDEF0123456789AB";
const pending = { status: "pending", reference } as const;
const issued = {
  status: "issued",
  reference,
  downloadUrl: `${statementApi}/${reference}`,
} as const;

test("checks explicit pending replies with the exact saved request until issued", async () => {
  const replies = [
    Response.json(pending, { status: 202 }),
    Response.json(pending, { status: 202 }),
    Response.json(issued),
  ];
  const saved: StatementIssue[] = [];
  const delays: number[] = [];
  const outcome = await reconcileStatementIssue(
    initial,
    new AbortController().signal,
    (issue) => saved.push(issue),
    async (url, options) => {
      assert.equal(url, statementApi);
      assert.equal(options?.method, "POST");
      assert.equal(options?.body, JSON.stringify(input));
      assert.ok(options?.signal);
      return replies.shift()!;
    },
    async (delay) => {
      delays.push(delay);
    },
  );

  assert.equal(outcome, "issued");
  assert.equal(replies.length, 0);
  assert.deepEqual(delays, [1_200, 2_500]);
  assert.deepEqual(saved, [
    { ...input, ...pending },
    { ...input, ...pending },
    { ...input, ...issued },
  ]);
});

test("limits automatic checks to three additional requests", async () => {
  const delays: number[] = [];
  const saved: StatementIssue[] = [];
  const outcome = await reconcileStatementIssue(
    initial,
    new AbortController().signal,
    (issue) => saved.push(issue),
    async () => Response.json(pending, { status: 202 }),
    async (delay) => {
      delays.push(delay);
    },
  );

  assert.equal(outcome, "pending");
  assert.deepEqual(delays, [1_200, 2_500, 5_000]);
  assert.equal(saved.length, 4);
  assert.deepEqual(saved.at(-1), { ...input, ...pending });
});

test("stops automatically on an indeterminate reply and preserves the last known pending issue", async () => {
  for (const error of [
    new Response(null, { status: 503 }),
    Response.json(
      { ...pending, reference: "WCD-00000000000000000000" },
      { status: 202 },
    ),
    Response.json(pending),
  ]) {
    const replies = [Response.json(pending, { status: 202 }), error];
    const saved: StatementIssue[] = [];
    let calls = 0;
    await assert.rejects(
      reconcileStatementIssue(
        initial,
        new AbortController().signal,
        (issue) => saved.push(issue),
        async () => replies[calls++],
        async () => {},
      ),
      /Statement issuance outcome uncertain|Invalid statement issuance response/,
    );
    assert.equal(calls, 2);
    assert.deepEqual(saved, [{ ...input, ...pending }]);
  }
});

test("cancels a scheduled check during navigation without changing the saved request", async () => {
  const controller = new AbortController();
  const firstSaved = Promise.withResolvers<void>();
  const saved: StatementIssue[] = [];
  let calls = 0;
  const rejected = assert.rejects(
    reconcileStatementIssue(
      initial,
      controller.signal,
      (issue) => {
        saved.push(issue);
        firstSaved.resolve();
      },
      async () => {
        calls += 1;
        return Response.json(pending, { status: 202 });
      },
    ),
    { name: "AbortError" },
  );

  await firstSaved.promise;
  controller.abort();
  await rejected;
  assert.equal(calls, 1);
  assert.deepEqual(saved, [{ ...input, ...pending }]);
});
