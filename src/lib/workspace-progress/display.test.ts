import assert from "node:assert/strict";
import test from "node:test";
import { focusStep, previousProgressDestination } from "./display.ts";
import type { ProgressRecord, ProgressStep } from "./types.ts";

function example(
  id: string,
  kind: ProgressRecord["kind"],
  hashes: string[],
): ProgressRecord {
  return {
    id,
    kind,
    title: "same title",
    stage: "Held",
    next: null,
    href: "/",
    refs: [],
    steps: [],
    agreementHashes: hashes,
  };
}
test("old progress bookmarks open the specific item and view", () => {
  const id = "2c8ab111-de93-4caf-94e9-5dabda34f356";
  assert.equal(
    previousProgressDestination("job:" + id, "map"),
    "/agent-jobs/" + id + "?progress=map#item-progress",
  );
  assert.equal(
    previousProgressDestination("agreement:" + id, "queue"),
    "/workspace/agreements/" + id + "?progress=next#item-progress",
  );
  assert.equal(
    previousProgressDestination("agreement:" + id, "board"),
    "/workspace/agreements/" + id + "?progress=stage#item-progress",
  );
  for (const bad of [
    undefined,
    "all",
    "job:../",
    "agreement:https://example.com",
  ])
    assert.equal(previousProgressDestination(bad, "map"), "/workspace");
});
test("focus on the stage needing attention", () => {
  const item = example("1", "agreement", []);
  const stage = (id: string, state: ProgressStep["state"]): ProgressStep => ({
    id,
    title: id,
    state,
    refs: [],
    description: id,
  });
  item.steps = [
    stage("issued", "complete"),
    stage("waiting", "current"),
    stage("hold", "attention"),
  ];
  assert.equal(focusStep(item)?.id, "hold");
});
