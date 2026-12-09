import assert from "node:assert/strict";
import { test } from "node:test";
import { signuDocAppLinks, signuDocProductHref } from "./signudoc-app-links.ts";

test("product links contain only explicit public origins", () => {
  assert.deepEqual(signuDocAppLinks({}), {});
  assert.deepEqual(
    signuDocAppLinks({ SIGNUDOC_AGENTS_URL: "https://agents.example/" }),
    { agents: "https://agents.example" },
  );
  for (const value of [
    "http://outside.example",
    "https://u@outside.example",
    "https://apps.example/path",
    "https://apps.example/?token=value",
  ]) {
    assert.throws(() => signuDocAppLinks({ SIGNUDOC_AGENTS_URL: value }));
  }
  assert.throws(() =>
    signuDocAppLinks({
      SIGNUDOC_AGENTS_URL: "http://localhost:3100",
      VERCEL: "1",
    }),
  );
});

test("handoffs keep the same record and require an explicitly configured sibling", (t) => {
  const path = "/workspace/agreements/123?tab=history";
  const old = {
    app: process.env.SIGNUDOC_APP,
    url: process.env.SIGNUDOC_AGREEMENTS_URL,
  };
  t.after(() => {
    if (old.app === undefined) delete process.env.SIGNUDOC_APP;
    else process.env.SIGNUDOC_APP = old.app;
    if (old.url === undefined) delete process.env.SIGNUDOC_AGREEMENTS_URL;
    else process.env.SIGNUDOC_AGREEMENTS_URL = old.url;
  });
  delete process.env.SIGNUDOC_APP;
  assert.equal(signuDocProductHref("agreements", path), path);
  process.env.SIGNUDOC_APP = "agents";
  delete process.env.SIGNUDOC_AGREEMENTS_URL;
  assert.equal(signuDocProductHref("agreements", path), undefined);
  process.env.SIGNUDOC_AGREEMENTS_URL = "https://agreements.example";
  assert.equal(
    signuDocProductHref("agreements", path),
    `https://agreements.example${path}`,
  );
  assert.throws(() => signuDocProductHref("agreements", "//outside.example"));
  assert.throws(() => signuDocProductHref("agreements", "/\\outside.example"));
});
