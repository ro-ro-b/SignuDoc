import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateWorkPlan } from "./model.ts";
import { workExamples } from "./examples.ts";
import { workFollowUp } from "./follow-up.ts";
import { checkedDraft } from "../../../scripts/agent-private-jobs/request-draft.mjs";

test("prepare an editable brief from open checks in the exact saved version", () => {
  for (const { plan, facts } of workExamples) {
    const result = evaluateWorkPlan(plan, facts);
    const follow = workFollowUp({ id: "case", version: 2, plan, result });
    if (result.status === "pass") {
      assert.equal(follow, undefined);
      continue;
    }
    assert.ok(follow);
    assert.equal(follow.reference, "case.2");
    assert.ok(follow.request.includes(plan.question));
    for (const f of result.findings)
      assert.equal(
        follow.request.includes("- " + f.label),
        f.status !== "pass",
      );
    const job = checkedDraft({
      title: follow.title,
      request: follow.request,
      deliverable: follow.deliverable,
      pricing: "unpaid",
    });
    assert.equal(job.sellerEmail, "");
  }
});
