import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  evaluateWorkPlan,
  workLimits,
  type WorkPlan,
} from "../agent-workbench/model.ts";
import { registerWorkPlanPreviewTool } from "./work-plan-preview.ts";

test("work plan previews evaluate supplied evidence without opening sources or saving changes", async (t) => {
  const server = new McpServer({ name: "Test Agents", version: "1" });
  const client = new Client({ name: "Test reviewer", version: "1" });
  let permitted = true;
  registerWorkPlanPreviewTool(server, async (scope) => {
    assert.equal(scope, "workspace:read");
    if (!permitted)
      throw new TenantError("forbidden", "Read access is required.", 403);
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Preview attempted to open a source.");
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const { tools } = await client.listTools();
  assert.deepEqual(tools[0].annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });

  const plan: WorkPlan = {
    name: "Library room booking",
    question: "Does the proposed venue meet the event requirements?",
    checks: [
      { id: "room", label: "Requested room", kind: "equals", expected: "B" },
      { id: "seats", label: "Capacity", kind: "at_least", expected: "30" },
      { id: "access", label: "Accessible entrance", kind: "present" },
    ],
  };
  const facts = [
    { checkId: "room", value: "B", source: "https://evidence.invalid/booking" },
    { checkId: "seats", value: "20", source: "Booking form, p. 2" },
    { checkId: "access", value: "Ramped entry", source: "" },
  ];
  const revisedFacts = [
    { checkId: "seats", value: "32", source: "Revised booking form, p. 2" },
    { checkId: "access", value: "Ramped entry", source: "Venue guide, p. 4" },
  ];
  const call = async (overrides: Record<string, unknown> = {}) => {
    const response = await client.callTool({
      name: "preview_work_plan",
      arguments: { plan, facts, ...overrides },
    });
    return {
      isError: response.isError,
      data: response.structuredContent as Record<string, unknown> | undefined,
    };
  };

  const baseline = await call();
  assert.ok(!baseline.isError);
  const evaluation = evaluateWorkPlan(plan, facts);
  assert.deepEqual(baseline.data?.current, {
    ...evaluation,
    summary:
      "1 of 3 checks met the supplied rules. 1 check needs attention. A value or source is missing for 1 check.",
  });
  assert.deepEqual(evaluation.counts, { pass: 1, attention: 1, missing: 1 });
  assert.equal(baseline.data?.whatIf, null);
  assert.match(String(baseline.data?.evidenceLimit), /separate verification/);

  const hypothetical = await call({ revisedFacts });
  assert.ok(!hypothetical.isError);
  assert.deepEqual(hypothetical.data?.current, baseline.data?.current);
  assert.deepEqual(hypothetical.data?.whatIf, {
    ...evaluateWorkPlan(plan, [facts[0], ...revisedFacts]),
    summary: "3 of 3 checks met the supplied rules.",
    revisedCheckIds: ["seats", "access"],
  });
  assert.deepEqual((await call()).data, baseline.data);
  assert.equal(fetch.mock.callCount(), 0);

  const duplicateRevision = {
    revisedFacts: [revisedFacts[0], revisedFacts[0]],
  };
  const invalid = await call(duplicateRevision);
  assert.equal(invalid.isError, true);
  assert.equal(invalid.data?.code, "invalid_request");
  const oversized = await call({
    facts: Array(workLimits.checks + 1).fill(facts[0]),
  });
  assert.equal(oversized.isError, true);

  permitted = false;
  const denied = await call(duplicateRevision);
  assert.equal(denied.isError, true);
  assert.equal(denied.data?.code, "forbidden");
});
