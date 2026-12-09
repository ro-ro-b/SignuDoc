import assert from "node:assert/strict";
import { test } from "node:test";
import type { SenderPresence } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import { readNativeTemplateMatches } from "./native-template-lookup.ts";

const org = "111111111111111111111111",
  name = "sd-intake-g-fixture";
const id = (i: number) => i.toString(16).padStart(24, "0");
const row = (i: number) => ({ id: id(i), name: "other-" + i });
const detail = (item: { id: string; name: string }) => ({
  ...item,
  owner: "0x" + "1".repeat(40),
  object: { custom: { schema: "fixture" } },
  actions: [],
});
type Feed = (u: URL) => Response;
const ok = (v: unknown) => Response.json(v);
const no = () =>
  Response.json({ message: "sensitive provider diagnostic" }, { status: 400 });
function fixture(feed: Feed, credentialOrg = org) {
  const requests: URL[] = [];
  const transport = {
    bases: {
      identity: "https://identity.example.test",
      sandbox: "https://sandbox.example.test",
    },
    limits: {
      attempts: 1,
      backoffMs: [],
      maxResponseBytes: 50000,
      timeoutMs: 1000,
    },
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init),
        u = new URL(r.url);
      assert.equal(r.method, "GET");
      assert.equal(r.headers.get("authorization"), "Bearer fixture-only");
      requests.push(u);
      return feed(u);
    },
  };
  const context = {
    transport,
    workspace: { transport },
  } as unknown as TenantContext;
  const presence = {
    workspace: { organizationId: org },
    access: {
      credential: () => ({
        kind: "access",
        organizationId: credentialOrg,
        token: "fixture-only",
      }),
      refreshOnce: async () => false,
    },
  } as unknown as SenderPresence;
  return {
    lookup: () => readNativeTemplateMatches(context, presence, name),
    requests,
  };
}
function inventoryPage(u: URL, rows: { id: string; name: string }[]) {
  assert.equal(u.pathname, "/templates");
  assert.equal(u.searchParams.get("org_id"), org);
  assert.equal(u.searchParams.get("order"), "asc");
  const n = Number(u.searchParams.get("limit")),
    cursor = u.searchParams.get("next");
  const start = cursor ? Number(/^opaque:([0-9]+)\+\/=/.exec(cursor)?.[1]) : 0;
  assert.ok(Number.isSafeInteger(start));
  return {
    templates: rows.slice(start, start + n),
    next: start + n < rows.length ? "opaque:" + (start + n) + "+/=" : "",
    total: rows.length,
  };
}
test("the exact authenticated filter proves absence or reads one matching private detail", async () => {
  const empty = fixture(() => ok({ templates: [] }));
  assert.deepEqual((await empty.lookup()).matches, []);
  assert.equal(empty.requests.length, 1);
  const one = { id: id(3), name };
  const found = fixture((u) =>
    u.pathname === "/templates" ? ok({ templates: [one] }) : ok(detail(one)),
  );
  assert.deepEqual(
    (await found.lookup()).matches?.map((t) => t.custom),
    [{ schema: "fixture" }],
  );
  assert.deepEqual(
    found.requests.map((u) => u.pathname),
    ["/templates", "/templates/" + one.id],
  );
  const rich = fixture(() =>
    ok({
      templates: [
        {
          ...detail(one),
          factory: { max_supply: 1, minted_count: 0 },
          object: { custom: {}, metadata: {} },
          public_access: { custom: [] },
        },
      ],
    }),
  );
  assert.equal((await rich.lookup()).matches?.[0]?.id, one.id);
  assert.equal(rich.requests.length, 1);
  const conflict = fixture(() => ok({ templates: [], total: 1 }));
  assert.equal((await conflict.lookup()).matches, null);
  assert.equal(conflict.requests.length, 1);
  const mismatch = fixture((u) =>
    u.pathname === "/templates" ? ok({ templates: [one] }) : ok(detail(row(3))),
  );
  assert.equal((await mismatch.lookup()).matches, null);
});
test("full terminal pages, opaque continuations and summary-only rows are independently confirmed", async () => {
  for (const length of [25, 50, 59]) {
    const rows = Array.from({ length }, (_, i) => row(i));
    for (const found of [false, true]) {
      if (found) rows[length - 1] = { id: id(length - 1), name };
      const f = fixture((u) =>
        u.searchParams.has("name")
          ? no()
          : u.pathname === "/templates"
            ? ok(inventoryPage(u, rows))
            : ok(detail(rows.at(-1)!)),
      );
      assert.deepEqual(
        (await f.lookup()).matches?.map((t) => t.name),
        found ? [name] : [],
      );
      assert.ok(f.requests.some((u) => u.searchParams.get("limit") === "24"));
      assert.ok(
        f.requests.some((u) => u.searchParams.get("next")?.includes("+/=")),
      );
    }
  }
});
test("ignored filters cannot prove absence and an earlier observed match cannot disappear", async () => {
  const rows = [row(1), { id: id(2), name }];
  const f = fixture((u) =>
    u.searchParams.has("name")
      ? ok({ templates: [rows[0]] })
      : u.pathname === "/templates"
        ? ok(inventoryPage(u, rows))
        : ok(detail(rows[1]!)),
  );
  assert.equal((await f.lookup()).matches?.[0]?.id, id(2));
  const missing = fixture((u) =>
    u.searchParams.has("name")
      ? ok({ templates: rows })
      : ok({ templates: [] }),
  );
  assert.equal((await missing.lookup()).matches, null);
});
test("duplicate names, malformed pages, changed order, missing continuations, inconsistent counts and cursor loops hold", async () => {
  const all = Array.from({ length: 51 }, (_, i) => row(i));
  const feeds: Feed[] = [
    () =>
      ok({
        templates: [
          { id: id(1), name },
          { id: id(2), name },
        ],
      }),
    () => ok({ items: [], next: "" }),
    () => ok({ templates: [{ id: id(1) }] }),
    () => ok({ templates: [{ ...row(1), org_id: id(7) }] }),
    () => ok({ templates: [], next_cursor: "private cursor" }),
    () => ok({ templates: [], pagination: { total_pages: 2 } }),
    () => ok({ templates: [row(1)], next: { unexpected: true } }),
    () => ok({ templates: [], has_more: true }),
    () => ok({ templates: [row(2), row(1)] }),
    () => ok({ templates: [row(1)], next: "private cursor" }),
    () => ok({ templates: [], next: "private cursor" }),
    (u) => ok({ templates: all.slice(0, Number(u.searchParams.get("limit"))) }),
    (u) => {
      const page = inventoryPage(u, all);
      return ok({
        ...page,
        total: page.total + (u.searchParams.has("next") ? 1 : 0),
      });
    },
    (u) => {
      const page = inventoryPage(u, all);
      if (u.searchParams.get("limit") === "24" && !u.searchParams.has("next"))
        page.templates[0] = { ...row(0), name: "renamed" };
      return ok(page);
    },
    (u) => {
      const rows = all.map((r, i) =>
        i === 1 || i === 40 ? { ...r, name } : r,
      );
      return ok(inventoryPage(u, rows));
    },
    (u) => {
      const page = inventoryPage(u, all);
      if (u.searchParams.has("next")) return no();
      return ok(page);
    },
  ];
  for (const feed of feeds) {
    const f = fixture((u) => (u.searchParams.has("name") ? no() : feed(u)));
    const result = await f.lookup();
    assert.equal(result.matches, null);
    assert.doesNotMatch(
      result.detail,
      /private cursor|sensitive provider diagnostic|Bearer|fixture-only/,
    );
  }
});
test("stale authority, malformed detail, unbounded inventories and denied reads remain held", async () => {
  const f = fixture(() => ok({ templates: [] }), id(2));
  assert.equal((await f.lookup()).matches, null);
  assert.equal(f.requests.length, 0);
  const denied = fixture(() => new Response(null, { status: 403 }));
  assert.equal((await denied.lookup()).matches, null);
  assert.equal(denied.requests.length, 1);
  const rows = Array.from({ length: 600 }, (_, i) => row(i));
  const bound = fixture((u) =>
    u.searchParams.has("name") ? no() : ok(inventoryPage(u, rows)),
  );
  assert.match((await bound.lookup()).detail, /bounded page limit/);
  assert.equal(bound.requests.length, 21);
  const wrong = fixture((u) =>
    u.searchParams.has("name")
      ? ok({ templates: [{ id: id(1), name }] })
      : ok({ id: id(1), name }),
  );
  assert.equal((await wrong.lookup()).matches, null);
});
