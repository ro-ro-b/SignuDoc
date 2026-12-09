import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { WorkspaceNetwork } from "../dual-workspace/protocol.ts";
import { signuDocAppAllowsPath, type SignuDocApp } from "../signudoc-app.ts";
import {
  hasConflictingHostedJobScopes,
  hostedReviewFlowScopes,
  supportedWorkspaceMcpScopes,
  type HostedReviewFlowScope,
} from "./grant-options.ts";
import { hostedReviewerToolNames } from "./hosted-reviewer-tools.ts";
import { hostedReviewFlowToolNames } from "./review-flow-tools.ts";
import { createProductServer } from "./server.ts";

const reviews = {
  get_agent_work_queue: {},
  verify_agent_delivery: {
    jobId: "00000000-0000-4000-9000-000000000001",
    deliveryId: "00000000-0000-4000-9000-000000000002",
  },
  preview_work_plan: {
    plan: {
      name: "Sample plan",
      question: "Is evidence available?",
      checks: [{ id: "evidence", label: "Evidence", kind: "present" }],
    },
    facts: [],
  },
  preview_freight_review: {
    carrier: "Example Freight",
    shipmentsCsv: "shipments",
    ratesCsv: "rates",
  },
};
const funding = {
  claim_sandbox_funds: {
    organizationId: "0123456789abcdef01234567",
    amount: "1",
    confirm: true,
  },
  check_sandbox_claim: { claimId: "claim_0123456789abcdef01234567" },
};

test("MCP tools, guide and permissions are scoped to the selected app", async (t) => {
  const origin = "https://signudoc.example";
  const environment = {
    NODE_ENV: "test",
    SIGNUDOC_APP: "",
    SIGNUDOC_CLASSIC_MCP: "on",
    APP_URL: origin,
    BETTER_AUTH_SECRET: "classic-connector-unit-test-only-secret",
    DUAL_WORKSPACES: "on",
    DUAL_WORKSPACE_NETWORK: "sandbox",
    DUAL_WORKSPACE_SECRET: "workspace-connector-unit-test-only-secret",
    DUAL_WORKSPACE_STAND_IN_URL: "",
  };
  const previous = Object.entries(environment).map(([name, value]) => {
    const original = process.env[name];
    process.env[name] = value;
    return [name, original] as const;
  });
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  async function discover(
    app: SignuDocApp | null,
    network: WorkspaceNetwork,
    connector = "/api/mcp",
    receiptOnly = false,
    flowScope?: HostedReviewFlowScope,
  ) {
    process.env.SIGNUDOC_APP = app ?? "";
    process.env.DUAL_WORKSPACE_NETWORK = network;
    const request = new Request(origin + connector, { method: "POST" });
    const server = createProductServer(request, { origin, network }, receiptOnly, flowScope);
    const client = new Client({ name: "test-agent", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(a);
      await client.connect(b);
      const { tools } = await client.listTools();
      const names = new Set(tools.map(({ name }) => name));
      if (receiptOnly || flowScope) return { tools, names, topics: new Map() };
      const guide = await client.callTool({
        name: "get_signudoc_guide",
        arguments: {},
      });
      assert.ok(!guide.isError);
      const workflows = (
        guide.structuredContent as {
          workflows?: {
            topic: string;
            url: string;
            instructions: string;
            suggestedTools: string[];
            related?: Record<string, string>;
          }[];
        }
      )?.workflows;
      assert.ok(Array.isArray(workflows));
      assert.ok(names.has("get_connection_identity"));
      assert.ok(names.has("read_workspace_console"));
      for (const { url, suggestedTools, related } of workflows) {
        for (const link of [url, ...Object.values(related ?? {})]) {
          assert.equal(new URL(link).origin, origin);
          assert.ok(
            signuDocAppAllowsPath(app, new URL(link).pathname, network),
          );
        }
        for (const name of suggestedTools)
          assert.ok(names.has(name), app + " " + name);
      }
      const jobReview = app === "agents" || (!app && network === "sandbox");
      const described = workflows.flatMap(
        ({ suggestedTools }) => suggestedTools,
      );
      for (const [name, args] of Object.entries(reviews)) {
        const supported = name.startsWith("preview_")
          ? app === "agents"
          : jobReview;
        assert.equal(names.has(name), supported, `${network} ${app} ${name}`);
        assert.equal(described.includes(name), supported);
        if (!supported) continue;
        assert.equal(
          tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint,
          true,
        );
        const denied = await client.callTool({ name, arguments: args });
        assert.equal(denied.isError, true);
        assert.deepEqual(denied.structuredContent, {
          code: "forbidden",
          message:
            "Use an active bearer token issued in Workspace agent access.",
        });
      }
      for (const [name, args] of Object.entries(funding)) {
        assert.equal(names.has(name), network === "sandbox");
        if (network === "sandbox") continue;
        const denied = await client.callTool({ name, arguments: args });
        assert.equal(denied.isError, true);
        assert.deepEqual(denied.content, [
          { type: "text", text: `MCP error -32602: Tool ${name} not found` },
        ]);
        assert.equal(denied.structuredContent, undefined);
      }
      return {
        tools,
        names,
        topics: new Map(workflows.map((flow) => [flow.topic, flow])),
      };
    } finally {
      await client.close();
      await server.close();
    }
  }

  const apps = {
    issuance: { tool: "issue_document_proof", topic: "documents" },
    agreements: { tool: "create_agreement_draft", topic: "agreements" },
    agents: { tool: "issue_agent_job", topic: "jobs" },
  } as const;
  const appNames = Object.keys(apps) as (keyof typeof apps)[];
  const agentTools = new Map<
    WorkspaceNetwork,
    Awaited<ReturnType<typeof discover>>["tools"]
  >();
  for (const network of ["sandbox", "mainnet"] as const) {
    for (const app of [...appNames, null]) {
      const { tools, names, topics } = await discover(app, network);
      const profile = `${network} ${app ?? "combined"}`;
      for (const owner of appNames) {
        const expected =
          (!app || app === owner) &&
          (owner !== "issuance" || network === "sandbox");
        assert.equal(names.has(apps[owner].tool), expected, profile);
        assert.equal(topics.has(apps[owner].topic), expected, profile);
      }
      const issuanceGuide = topics.get("documents");
      if (issuanceGuide) {
        assert.match(issuanceGuide.instructions, /ML-DSA-65 and ECDSA P-256/);
        assert.match(issuanceGuide.instructions, /matching Dual Sandbox issuance record/);
      }
      const agreementGuide = topics.get("proof");
      if (agreementGuide) {
        assert.match(agreementGuide.instructions, /\.signudoc verification bundle/);
        assert.match(agreementGuide.instructions, /PDF seal and the corresponding agreement record on Dual separately/);
      }
      assert.equal(
        names.has("prepare_quote_request"),
        !app || app === "agents",
        profile,
      );
      assert.equal(
        names.has("classic_list_envelopes"),
        !app || app === "agreements",
        profile,
      );
      assert.equal(
        names.has("review_agreement_network_actions"),
        !app || app === "agreements",
        profile,
      );
      for (const name of [
        "revoke_repeat_order",
        "read_agent_spend_counts",
        "settle_agent_test_order",
      ]) {
        assert.equal(names.has(name), !app && network === "sandbox", profile);
      }
      assert.equal(topics.has("work"), app === "agents", profile);
      assert.equal(topics.has("freight"), app === "agents", profile);
      const savedReviews = app === "agents" && network === "sandbox";
      const work = origin + "/workspace/agent-reviews";
      assert.equal(
        topics.get("jobs")?.related?.work,
        savedReviews ? work : undefined,
      );
      if (app === "agents") {
        agentTools.set(network, tools);
        const connect = origin + "/workspace/agent-access";
        assert.equal(topics.get("work")?.url, savedReviews ? work : connect);
        assert.equal(
          topics.get("freight")?.url,
          savedReviews ? work + "/freight" : connect,
        );
        assert.equal(
          topics.get("work")?.related?.jobs,
          savedReviews ? origin + "/workspace/agent-jobs" : undefined,
        );
      }
    }
  }
  const sandboxTools = agentTools.get("sandbox")!;
  const mainnetTools = agentTools.get("mainnet")!;
  const byName = (left: { name: string }, right: { name: string }) =>
    left.name.localeCompare(right.name);
  assert.equal(mainnetTools.length, 20);
  const sandboxExtras = new Set([
    "prepare_supplier_quote_revision",
    "check_supplier_quote_revision",
    "submit_supplier_quote_revision",
    "compare_attached_quote",
    "draft_quote_re_review",
    "show_agent_job",
    "show_purchase_changes",
  ]);
  assert.equal(sandboxTools.length, 29);
  for (const name of sandboxExtras)
    assert.ok(sandboxTools.some((tool) => tool.name === name));
  assert.deepEqual(
    sandboxTools
      .filter(
        ({ name }) => !Object.hasOwn(funding, name) && !sandboxExtras.has(name),
      )
      .sort(byName),
    mainnetTools.sort(byName),
  );
  assert.deepEqual(supportedWorkspaceMcpScopes("mainnet", "issuance"), [
    "workspace:read",
  ]);
  assert.deepEqual(supportedWorkspaceMcpScopes("sandbox", "issuance"), [
    "workspace:read",
    "workspace:operate",
    "documents:issue",
    "documents:manage",
  ]);
  for (const network of ["sandbox", "mainnet"] as const) {
    assert.deepEqual(supportedWorkspaceMcpScopes(network, "agreements"), [
      "workspace:read",
      "agreements:prepare",
      "workspace:operate",
    ]);
    assert.deepEqual(supportedWorkspaceMcpScopes(network, "agents"), [
      "workspace:read",
      "workspace:operate",
      ...(network === "sandbox"
        ? ["quotes:supply", "jobs:dispatch", "jobs:review", "jobs:receipt", ...hostedReviewFlowScopes]
        : []),
    ]);
  }
  assert.deepEqual(supportedWorkspaceMcpScopes("sandbox", "agents", "manual"), [
    "workspace:read", "workspace:operate", "quotes:supply",
  ]);
  assert.equal(hasConflictingHostedJobScopes(["workspace:read", "jobs:review"]), false);
  assert.equal(hasConflictingHostedJobScopes(["workspace:read", "jobs:review", "jobs:dispatch"]), true);
  assert.equal(hasConflictingHostedJobScopes(["workspace:read", "jobs:review", "workspace:operate"]), true);

  const hosted = await discover("agents", "sandbox", "/api/mcp/connect");
  const mainnetHosted = await discover("agents", "mainnet", "/api/mcp/connect");
  const combinedHosted = await discover(null, "sandbox", "/api/mcp/connect");
  for (const name of ["decide_agent_job", "record_agent_acceptance_proof"]) {
    assert.deepEqual(
      hosted.tools.find((tool) => tool.name === name)?._meta?.securitySchemes,
      [{ type: "oauth2", scopes: ["workspace:read", "workspace:operate"] }],
    );
    assert.equal(
      mainnetHosted.tools.find((tool) => tool.name === name)?._meta?.securitySchemes,
      undefined,
    );
  }
  for (const [index, name] of hostedReviewerToolNames.entries()) {
    const scopes = name === "verify_reviewer_receipt"
      ? ["jobs:receipt"]
      : ["workspace:read", index < 2 ? "jobs:dispatch" : "jobs:review"];
    assert.deepEqual(
      hosted.tools.find((tool) => tool.name === name)?._meta?.securitySchemes,
      [{ type: "oauth2", scopes }],
    );
    assert.equal(mainnetHosted.names.has(name), false);
    assert.equal(combinedHosted.names.has(name), false);
    assert.equal(sandboxTools.some((tool) => tool.name === name), false);
  }
  const receiptOnly = await discover("agents", "sandbox", "/api/mcp/connect", true);
  assert.deepEqual([...receiptOnly.names], ["verify_reviewer_receipt"]);
  for (const role of ["buyer", "reviewer"] as const) {
    const scope = `jobs:flow-${role}` as const;
    const exact = await discover("agents", "sandbox", "/api/mcp/connect", false, scope);
    assert.deepEqual([...exact.names].sort(), [...hostedReviewFlowToolNames[role]].sort());
    for (const tool of exact.tools) {
      assert.deepEqual(tool._meta?.securitySchemes, [{ type: "oauth2", scopes: [scope] }]);
      assert.ok(hosted.names.has(tool.name));
      assert.ok(!mainnetHosted.names.has(tool.name));
      assert.ok(!combinedHosted.names.has(tool.name));
    }
  }
});
