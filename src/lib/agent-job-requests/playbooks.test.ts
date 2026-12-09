import assert from "node:assert/strict";
import test from "node:test";
import { checkedDraft } from "../../../scripts/agent-private-jobs/request-draft.mjs";
import { blankRequest } from "./compose.ts";
import {
  missingBriefDetails,
  playbookFromDraft,
  playbookStorageKey,
  readPlaybooks,
  starterPlaybooks,
  startFromPlaybook,
} from "./playbooks.ts";

const id = "e24ec1a6-a322-4cc3-844e-a7e4748de378";

test("starter playbooks supply an editable brief with concrete deliverable and criteria", () => {
  for (const starter of starterPlaybooks) {
    const draft = startFromPlaybook(starter);
    assert.equal(draft.sellerName, "");
    assert.equal(draft.sellerEmail, "");
    assert.equal(draft.deadline, "");
    assert.equal(draft.workflow, undefined);
    assert.ok(missingBriefDetails(draft).length > 0);
    assert.ok(draft.criteria.split("\n").length >= 3);
    const completed = {
      ...draft,
      request: draft.request.replace(/\{\{[^{}]+\}\}/g, "Fictional reference"),
      sellerName: "Sample Reviewer",
      sellerEmail: "reviewer@example.invalid",
      deadline: "2026-12-04",
    };
    assert.deepEqual(missingBriefDetails(completed), []);
    assert.deepEqual(checkedDraft(completed, true), completed);
  }
});

test("saved playbooks carry only reusable work fields and keep placeholder names unique", () => {
  const draft = {
    ...blankRequest,
    title: "Review {{record}}",
    request:
      "Use the signed copy of {{record}} and compare it to {{baseline}}.",
    deliverable: "A short review memo.",
    criteria: "Identify the referenced record and cite the matching page.",
    pricing: "unpaid" as const,
    sellerName: "Previous seller",
    sellerEmail: "prior@example.invalid",
    deadline: "2026-12-05",
    workflow: {
      definition: { title: "Evidence from a previous job" },
    } as typeof blankRequest.workflow,
  };
  const saved = playbookFromDraft(id, "  Monthly review  ", draft);
  assert.deepEqual(saved, {
    id,
    name: "Monthly review",
    brief: {
      title: draft.title,
      request: draft.request,
      deliverable: draft.deliverable,
      criteria: draft.criteria,
      pricing: draft.pricing,
    },
  });
  assert.deepEqual(missingBriefDetails(startFromPlaybook(saved)), [
    "record",
    "baseline",
  ]);
  assert.throws(
    () => playbookFromDraft(id, "Empty", { ...draft, deliverable: "  " }),
    /deliverable/,
  );
});

test("storage is isolated by workspace and network and reads only valid bounded playbooks", () => {
  const scope = playbookStorageKey("sandbox", "workspace-a");
  assert.notEqual(scope, playbookStorageKey("sandbox", "workspace-b"));
  assert.notEqual(scope, playbookStorageKey("mainnet", "workspace-a"));
  const valid = playbookFromDraft(
    id,
    "Comparison",
    startFromPlaybook(starterPlaybooks[0]),
  );
  const damaged = { id: "missing", name: "broken", brief: {} };
  const extras = {
    ...valid,
    brief: { ...valid.brief, sellerEmail: "old@example.invalid" },
  };
  assert.deepEqual(readPlaybooks(JSON.stringify([damaged, extras, valid])), [
    valid,
  ]);
  assert.deepEqual(readPlaybooks("malformed"), []);
  assert.deepEqual(readPlaybooks(JSON.stringify({ valid })), []);
  assert.deepEqual(
    readPlaybooks(" ".repeat(100_001) + JSON.stringify([valid])),
    [],
  );
});
