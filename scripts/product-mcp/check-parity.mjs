import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { receipt as demoStatement } from "../../public/verify/statement/evidence.mjs";

const hosts = {
  sandbox: "https://icbmatrix-signudoc-sandbox.vercel.app",
  mainnet: "https://icbmatrix-signudoc-mainnet.vercel.app",
};

// These tools depend on the hosted fictional quote pilot or test funds.
// Any other catalog difference fails the managed release check.
const sandboxPilotTools = new Set([
  "issue_document",
  "issue_document_proof",
  "resume_document_issuance",
  "list_issued_documents",
  "replace_issued_document",
  "withdraw_issued_document",
  "read_issued_document",
  "verify_issued_document",
  "check_sandbox_claim",
  "claim_sandbox_funds",
  "prepare_quote",
  "read_quote_request",
  "read_agent_spend_counts",
  "revoke_repeat_order",
  "settle_agent_test_order",
]);

const requiredTools = [
  "get_connection_identity",
  "list_workspace_agreements",
  "create_agreement_draft",
  "review_agreement_network_actions",
  "record_agreement",
  "send_agreement",
  "read_public_object",
  "read_action_fees",
  "issue_agent_job",
];

async function inspectClassic(site, catalog) {
  const connection = new Client({
    name: "signudoc-classic-parity-check",
    version: "1.0.0",
  });
  try {
    await connection.connect(
      new StreamableHTTPClientTransport(new URL("/api/classic-mcp", site)),
    );
    const { tools } = await connection.listTools();
    const combined = [...catalog.keys()].filter((name) =>
      name.startsWith("classic_"),
    );
    assert.ok(combined.includes("classic_list_envelopes"));
    assert.deepEqual(tools.map(({ name }) => name).sort(), combined.sort());
    const result = await connection.callTool({
      name: "classic_list_envelopes",
      arguments: {},
    });
    assert.equal(result.isError, true, "Classic account reads require a grant");
    return tools.length;
  } finally {
    await connection.close();
  }
}

async function inspectNative(site) {
  const resource = site + "/api/mcp/connect";
  const discoveryUrl =
    site + "/.well-known/oauth-protected-resource/api/mcp/connect";
  const [challenge, discovery, issuer] = await Promise.all([
    fetch(resource, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          clientInfo: { name: "signudoc-parity-check", version: "1.0.0" },
          capabilities: {},
        },
      }),
      signal: AbortSignal.timeout(15_000),
    }),
    fetch(discoveryUrl, { signal: AbortSignal.timeout(15_000) }),
    fetch(site + "/.well-known/oauth-authorization-server", {
      signal: AbortSignal.timeout(15_000),
    }),
  ]);
  assert.equal(challenge.status, 401);
  assert.ok(challenge.headers.get("www-authenticate")?.includes(discoveryUrl));
  assert.equal(discovery.status, 200);
  assert.equal(issuer.status, 200);
  const resourceMetadata = await discovery.json();
  const authorizationMetadata = await issuer.json();
  assert.equal(resourceMetadata.resource, resource);
  assert.deepEqual(resourceMetadata.authorization_servers, [site]);
  assert.equal(authorizationMetadata.issuer, site);
  assert.ok(
    authorizationMetadata.code_challenge_methods_supported.includes("S256"),
  );
  return { anonymousDenied: challenge.status, pkce: "S256" };
}

async function inspect(network, site) {
  const connection = new Client({
    name: "signudoc-parity-check",
    version: "1.0.0",
  });
  try {
    await connection.connect(
      new StreamableHTTPClientTransport(new URL("/api/mcp", site)),
    );
    const { tools } = await connection.listTools();
    const catalog = new Map(tools.map((tool) => [tool.name, tool]));
    assert.equal(
      catalog.size,
      tools.length,
      network + " returned duplicate tools",
    );
    for (const name of requiredTools)
      assert.ok(catalog.has(name), network + " is missing " + name);

    const [guide, feeRate, denied, management] = await Promise.all([
      connection.callTool({ name: "get_signudoc_guide", arguments: {} }),
      connection.callTool({ name: "read_network_fee_rate", arguments: {} }),
      connection.callTool({ name: "get_connection_identity", arguments: {} }),
      fetch(new URL("/api/workspace/agent-access", site), {
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      }),
    ]);
    assert.ok(
      !guide.isError && !feeRate.isError,
      network + " public read failed",
    );
    assert.equal(guide.structuredContent.installation, site);
    assert.equal(guide.structuredContent.network, network);
    assert.equal(
      guide.structuredContent.manageAccess,
      site + "/workspace/agent-access",
    );
    for (const topic of guide.structuredContent.workflows)
      for (const name of topic.suggestedTools)
        assert.ok(
          catalog.has(name),
          network + " guide names an unavailable tool: " + name,
        );

    assert.equal(feeRate.structuredContent.network, network);
    assert.equal(feeRate.structuredContent.testFunds, network === "sandbox");
    assert.equal(
      denied.isError,
      true,
      network + " accepted an anonymous grant",
    );
    assert.equal(
      management.status,
      401,
      network + " grant management must require sign-in",
    );
    if (network === "sandbox") {
      const tool = "verify_issued_document";
      assert.equal(catalog.get(tool)?.annotations.readOnlyHint, true);
      const args = { reference: demoStatement.reference };
      const [matching, changed] = await Promise.all([
        connection.callTool({
          name: tool,
          arguments: { ...args, fileSha256: demoStatement.fileSha256 },
        }),
        connection.callTool({
          name: tool,
          arguments: { ...args, fileSha256: "0".repeat(64) },
        }),
      ]);
      assert.equal(matching.structuredContent?.status, "verified");
      assert.equal(matching.structuredContent.issuerIdentity?.status, "demo");
      assert.equal(changed.structuredContent?.status, "changed");
      assert.equal(
        changed.structuredContent.issuerIdentity?.status,
        "unverified",
      );
      assert.equal(changed.structuredContent.issuerIdentity.name, undefined);
    }

    return {
      catalog,
      workflowTopics: guide.structuredContent.workflows.length,
      anonymousWorkspaceDenied: denied.structuredContent?.code ?? true,
      anonymousGrantManagement: management.status,
      testFunds: feeRate.structuredContent.testFunds,
      classicTools: await inspectClassic(site, catalog),
      nativeSignIn: await inspectNative(site),
    };
  } finally {
    await connection.close();
  }
}

const [sandbox, mainnet] = await Promise.all(
  Object.entries(hosts).map(([network, site]) => inspect(network, site)),
);

const sandboxOnly = [...sandbox.catalog.keys()]
  .filter((name) => !mainnet.catalog.has(name))
  .sort();
const mainnetOnly = [...mainnet.catalog.keys()]
  .filter((name) => !sandbox.catalog.has(name))
  .sort();
assert.deepEqual(mainnetOnly, [], "Sandbox is missing tools that Mainnet has");
assert.deepEqual(
  sandboxOnly.filter((name) => !sandboxPilotTools.has(name)),
  [],
  "Mainnet is missing shared product tools",
);

for (const [name, mainnetTool] of mainnet.catalog) {
  assert.ok(
    !sandboxPilotTools.has(name),
    "Mainnet exposes the Sandbox-only tool " + name,
  );
  const sandboxTool = sandbox.catalog.get(name);
  assert.deepEqual(
    mainnetTool.inputSchema,
    sandboxTool.inputSchema,
    name + " takes different inputs",
  );
  assert.deepEqual(
    mainnetTool.annotations,
    sandboxTool.annotations,
    name + " has different tool annotations",
  );
}

const summary = ({ catalog, ...checks }) => ({
  tools: catalog.size,
  ...checks,
});
console.log(
  JSON.stringify(
    {
      sandbox: summary(sandbox),
      mainnet: summary(mainnet),
      sharedTools: mainnet.catalog.size,
      sandboxOnly,
    },
    null,
    2,
  ),
);
