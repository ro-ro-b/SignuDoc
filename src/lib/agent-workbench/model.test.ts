import assert from "node:assert/strict";
import test from "node:test";

import { workExamples } from "./examples.ts";
import {
  evaluateWorkPlan,
  validateWorkFacts,
  validateWorkPlan,
  workLimits,
  WorkValidationError,
  type WorkCheck,
  type WorkPlan,
} from "./model.ts";

function singleCheck(kind: WorkCheck["kind"], expected?: string): WorkPlan {
  return {
    name: "Custom review",
    question: "Does the supplied evidence meet this requirement?",
    checks: [{ id: "custom", label: "My check", kind, expected }],
  };
}

test("the fictional examples exercise exceptions, missing evidence, and a complete review", () => {
  const expected = [
    ["supplier-quote", "attention", { pass: 3, attention: 1, missing: 0 }],
    ["release-readiness", "missing", { pass: 3, attention: 0, missing: 1 }],
    ["research-review", "pass", { pass: 3, attention: 0, missing: 0 }],
  ];

  assert.deepEqual(
    workExamples.map(({ id, plan, facts }) => {
      const result = evaluateWorkPlan(plan, facts);
      assert.deepEqual(
        result.findings.map(({ checkId, source }) => ({ checkId, source })),
        plan.checks.map(({ id }) => ({
          checkId: id,
          source: facts.find(({ checkId }) => checkId === id)?.source ?? "",
        })),
      );
      return [id, result.status, result.counts];
    }),
    expected,
  );
});

test("a custom plan can define checks independently and missing evidence blocks a pass", () => {
  const plan = validateWorkPlan({
    name: " Fleet dispatch ",
    question: "Can van 7 return to duty?",
    checks: [
      { id: "release_form", label: "Workshop release", kind: "present" },
      { id: "vehicle", label: "Vehicle ID", kind: "equals", expected: "VAN-7" },
      { id: "road-test", label: "Road test", kind: "present" },
      {
        id: "window",
        label: "Dispatch date",
        kind: "on_or_before",
        expected: "2027-01-04",
      },
    ],
  });
  const result = evaluateWorkPlan(plan, [
    { checkId: "window", value: " ", source: "Dispatch register, van 7" },
    { checkId: "vehicle", value: "van-7", source: "Workshop form v2" },
    { checkId: "release_form", value: "Approved", source: "   " },
  ]);
  assert.equal(plan.name, "Fleet dispatch");
  assert.equal(result.status, "missing");
  assert.deepEqual(result.counts, { pass: 0, attention: 1, missing: 3 });
  assert.deepEqual(
    result.findings.map(({ status }) => status),
    ["missing", "attention", "missing", "missing"],
  );
  assert.match(result.findings[0].reason, /source reference/);
  assert.match(result.findings[2].reason, /value and its source/);
  assert.equal(result.findings[3].source, "Dispatch register, van 7");
});

test("threshold checks compare exact signed decimals across different scales", () => {
  const source = "Sample test report, p. 1";
  const decide = (kind: WorkCheck["kind"], expected: string, value: string) =>
    evaluateWorkPlan(singleCheck(kind, expected), [
      { checkId: "custom", value, source },
    ]).status;

  assert.equal(
    decide("at_most", "9007199254740992", "9007199254740993"),
    "attention",
  );
  assert.equal(
    decide("at_least", "0.10000000000000000001", "0.1"),
    "attention",
  );
  assert.equal(decide("at_least", "-1.024", "-1.0200"), "pass");
  assert.equal(decide("at_most", "-1.024", "-1.0200"), "attention");
  assert.equal(decide("at_most", "-0.00", "0.0000"), "pass");
  assert.equal(decide("at_least", ".5", "+0.500"), "pass");
  assert.equal(decide("at_most", "1000", "1,000"), "attention");
  assert.equal(decide("at_most", "1000", "1e3"), "attention");
  assert.throws(
    () => validateWorkPlan(singleCheck("at_most", "1".repeat(97))),
    /plain decimal/,
  );
});

test("deadline checks require real calendar dates and accept the exact deadline", () => {
  const plan = singleCheck("on_or_before", "2028-02-29");
  const check = (value: string) =>
    evaluateWorkPlan(plan, [
      { checkId: "custom", value, source: "Delivery note" },
    ]).findings[0];

  assert.equal(check("2028-02-29").status, "pass");
  assert.equal(check("2028-03-01").status, "attention");
  assert.match(check("2027-02-29").reason, /valid YYYY-MM-DD date/);
  assert.match(check("2028-02-29T00:00:00Z").reason, /valid YYYY-MM-DD date/);
  assert.throws(
    () => validateWorkPlan(singleCheck("on_or_before", "2031-04-31")),
    /valid date/,
  );
});

test("malformed plans and ambiguous evidence are rejected during validation", () => {
  const plan = singleCheck("present");
  const [check] = plan.checks;
  assert.throws(() => validateWorkPlan(null), WorkValidationError);
  for (const invalid of [String.fromCharCode(0), String.fromCharCode(0xd800)]) {
    assert.throws(
      () => validateWorkPlan({ ...plan, name: invalid }),
      WorkValidationError,
    );
  }
  assert.throws(
    () => validateWorkPlan({ ...plan, checks: [] }),
    /between 1 and/,
  );
  assert.throws(
    () =>
      validateWorkPlan({
        ...plan,
        checks: Array(workLimits.checks + 1).fill(check),
      }),
    /between 1 and/,
  );
  assert.throws(
    () => validateWorkPlan({ ...plan, checks: [{ ...check, id: "check 1" }] }),
    /invalid ID/,
  );
  assert.throws(
    () => validateWorkPlan({ ...plan, checks: [check, check] }),
    /duplicate ID/,
  );
  assert.throws(
    () =>
      validateWorkPlan({ ...plan, checks: [{ ...check, kind: "unknown" }] }),
    /invalid rule/,
  );
  assert.throws(
    () => validateWorkFacts([{ checkId: "gone", value: "", source: "" }], plan),
    /outside this plan/,
  );
  const fact = { checkId: "custom", value: "Provided", source: "Sample page" };
  assert.throws(
    () => validateWorkFacts([fact, fact], plan),
    /one evidence entry/,
  );
  assert.throws(
    () => validateWorkFacts([{ ...fact, value: 12 }], plan),
    /Evidence value must be text/,
  );
  assert.throws(
    () =>
      validateWorkFacts(
        [{ ...fact, source: "a".repeat(workLimits.source + 1) }],
        plan,
      ),
    /Evidence source must be text/,
  );
});

test("validating draft edits and rerunning a preview leaves its original evidence intact", () => {
  const sample = workExamples[0];
  const expected = evaluateWorkPlan(sample.plan, sample.facts);
  const plan = validateWorkPlan(sample.plan);
  const facts = validateWorkFacts(sample.facts, plan);

  plan.checks[0].expected = "7200";
  facts[0].source = "Sample quote CAB-117 rev 3, p. 2";
  const edited = evaluateWorkPlan(plan, facts);
  assert.deepEqual(edited.counts, { pass: 2, attention: 2, missing: 0 });
  assert.equal(edited.findings[0].source, facts[0].source);
  assert.equal(expected.findings[0].status, "pass");
  assert.equal(
    expected.findings[0].source,
    "Sample quote CAB-117 rev 2, p. 2, Total including tax",
  );
  assert.deepEqual(evaluateWorkPlan(sample.plan, sample.facts), expected);
});
