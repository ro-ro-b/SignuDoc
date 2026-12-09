import assert from "node:assert/strict";
import { test } from "node:test";
import { jobDraftStorageKey, parseJobIntent } from "./intents.ts";

test("only the four explicit private job intents select a starting form", () => {
  const intents = ["research", "create", "compare", "custom"] as const;
  for (const intent of intents) assert.equal(parseJobIntent(intent), intent);
  for (const value of [undefined, "", "Research", "audit", ["research"]]) {
    assert.equal(parseJobIntent(value), undefined);
  }
});

test("intent drafts cannot overwrite another intent or the existing workspace draft", () => {
  const scope = "workspace:owner";
  const original = jobDraftStorageKey("sandbox", scope);
  assert.equal(
    original,
    'signudoc-private-request-draft-v2:["sandbox","workspace:owner"]',
  );
  const keys = [
    original,
    jobDraftStorageKey("sandbox", scope, "research"),
    jobDraftStorageKey("sandbox", scope, "create"),
    jobDraftStorageKey("sandbox", scope, "compare"),
    jobDraftStorageKey("sandbox", scope, "custom"),
    jobDraftStorageKey("mainnet", scope, "research"),
    jobDraftStorageKey("sandbox", "workspace:another-owner", "research"),
  ];
  assert.equal(new Set(keys).size, keys.length);
});
