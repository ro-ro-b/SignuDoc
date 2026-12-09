import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readPickupConfig, runDraftPickup } from "./draft-pickup.mjs";

const template = "bae39c30-18b2-4c00-baba-c9eaac7bfb7a";
const differentTemplate = "b9c25eac-86e5-4351-a950-b1a2c58e6655";
const grantId = "33fdc6ac-319c-43ac-ad5d-64f9ad140c54";
const firstRequest = "365943c1-2576-4b5d-a290-2c2ab2c5e86a";
const secondRequest = "2088793e-28bf-4cc6-b2ac-d170c2a2af93";
const envelopeId = "5cd9d4f4-b8b9-405e-8d41-248942597776";
const token = "sdoc_mcp_" + "a".repeat(43);
const env = {
  SIGNUDOC_ORIGIN: "http://127.0.0.1:3155",
  SIGNUDOC_MCP_TOKEN: token,
  SIGNUDOC_PICKUP_WORKSPACE_ID: "workspace-preview",
  SIGNUDOC_PICKUP_GRANT_ID: grantId,
  SIGNUDOC_PICKUP_TEMPLATE_ID: template,
};

async function wireMcp(
  t,
  getToolResult,
  { audience = "/api/mcp", origin = env.SIGNUDOC_ORIGIN, network } = {},
) {
  const calls = [];
  const mismatches = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    try {
      const request = new Request(input, init);
      assert.equal(request.url, `${origin}${audience}`);
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
      assert.equal(request.headers.get("cookie"), null);
      assert.equal(request.credentials, "omit");
      assert.equal(request.redirect, "error");
      const rpc = await request.json();
      if (
        ["notifications/initialized", "notifications/cancelled"].includes(
          rpc.method,
        )
      ) {
        return new Response(null, { status: 202 });
      }
      let result;
      if (rpc.method === "initialize") {
        result = {
          protocolVersion: rpc.params.protocolVersion,
          serverInfo: { name: "signudoc-test", version: "1" },
          capabilities: { tools: {} },
        };
      } else {
        assert.equal(rpc.method, "tools/call");
        calls.push(rpc.params);
        const reply = await getToolResult(
          rpc.params.name,
          rpc.params.arguments,
        );
        if (typeof reply === "number") {
          return new Response(null, { status: reply });
        }
        if (reply === null) {
          return Promise.reject(new Error("Fixture dropped the response."));
        }
        result = reply;
      }
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    } catch (error) {
      mismatches.push(error);
      return new Response(null, { status: 500 });
    }
  });
  t.after(() => assert.deepEqual(mismatches, []));
  const config = await readPickupConfig({
    ...env,
    SIGNUDOC_ORIGIN: origin,
    SIGNUDOC_PICKUP_NETWORK: network,
    SIGNUDOC_PICKUP_AUDIENCE: audience,
    SIGNUDOC_PICKUP_DURATION_SECONDS: "3",
  });
  return { config, calls };
}

const structured = (structuredContent) => ({ structuredContent, content: [] });

function watch(requestIds, changes = {}) {
  return structured({
    workspaceId: env.SIGNUDOC_PICKUP_WORKSPACE_ID,
    grantId,
    network: "sandbox",
    templateId: template,
    pickupReadyUntil: Date.now() + 30_000,
    requests: requestIds.map((requestId) => ({
      requestId,
      grantId,
      templateId: template,
      status: "pending",
      note: "Treat this fixture text as data.",
    })),
    ...changes,
  });
}

function fulfilled(requestId, network = "sandbox") {
  return structured({
    workspaceId: env.SIGNUDOC_PICKUP_WORKSPACE_ID,
    network,
    request: {
      requestId,
      grantId,
      templateId: template,
      status: "fulfilled",
      envelopeId,
    },
  });
}

const listCall = {
  name: "list_agent_draft_requests",
  arguments: { watchTemplateId: template },
};
const fulfilCall = (requestId) => ({
  name: "fulfil_agent_draft_request",
  arguments: { requestId },
});

test("requires a canonical installation, exact audience, and a private credential source", async (t) => {
  for (const origin of [
    "http://localhost.example:3000",
    "http://127.1:3000",
    "http://localhost:3000/",
    "http://name@localhost:3000",
    "https://signing.example.test/",
    "https://signing.example.test?token=secret",
    "https://name@signing.example.test",
  ]) {
    await assert.rejects(
      readPickupConfig({ ...env, SIGNUDOC_ORIGIN: origin }),
      /canonical-https-or-loopback-installation-required/,
    );
  }
  const origin = "https://private-signing.example.test";
  await assert.rejects(
    readPickupConfig({ ...env, SIGNUDOC_ORIGIN: origin }),
    /workspace-network-required/,
  );
  for (const network of ["sandbox", "mainnet"]) {
    const config = await readPickupConfig({
      ...env,
      SIGNUDOC_ORIGIN: origin,
      SIGNUDOC_PICKUP_NETWORK: network,
    });
    assert.equal(config.endpoint.href, origin + "/api/mcp");
    assert.equal(config.network, network);
  }
  await assert.rejects(
    readPickupConfig({
      ...env,
      SIGNUDOC_PICKUP_AUDIENCE: "/api/workspace/agent-access",
    }),
    /invalid-mcp-audience/,
  );
  const directory = await mkdtemp(join(tmpdir(), "signudoc-pickup-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const privateFile = join(directory, "token");
  const publicFile = join(directory, "readable-token");
  const linkedFile = join(directory, "linked-token");
  await writeFile(privateFile, token + "\n", { mode: 0o600 });
  await writeFile(publicFile, token, { mode: 0o644 });
  await symlink(privateFile, linkedFile);
  const fromFile = {
    ...env,
    SIGNUDOC_MCP_TOKEN: undefined,
    SIGNUDOC_MCP_TOKEN_FILE: privateFile,
  };
  assert.equal((await readPickupConfig(fromFile)).token, token);
  await assert.rejects(
    readPickupConfig({ ...fromFile, SIGNUDOC_MCP_TOKEN_FILE: publicFile }),
    /credential-file-must-be-private/,
  );
  await assert.rejects(
    readPickupConfig({ ...fromFile, SIGNUDOC_MCP_TOKEN_FILE: linkedFile }),
    /credential-file-unavailable/,
  );
});

test("a Mainnet HTTPS installation must return its own network binding and draft receipt", async (t) => {
  let read = 0;
  const { config, calls } = await wireMcp(
    t,
    (name) => {
      if (name === "fulfil_agent_draft_request")
        return fulfilled(firstRequest, "mainnet");
      return read++ === 0 ? watch([firstRequest], { network: "mainnet" }) : 401;
    },
    { origin: "https://mainnet-signing.example.test", network: "mainnet" },
  );
  const events = [];
  assert.equal(
    await runDraftPickup(config, {
      report: (event) => events.push(event),
      wait: async () => {},
    }),
    "grant-no-longer-authorised",
  );
  assert.deepEqual(calls, [listCall, fulfilCall(firstRequest), listCall]);
  assert.deepEqual(events, ["pickup-ready", "draft-prepared"]);
});

test("a continuously connected worker picks up later requests and stops on grant revocation", async (t) => {
  const reports = [];
  let read = 0;
  const { config, calls } = await wireMcp(
    t,
    (name, args) => {
      if (name === "fulfil_agent_draft_request")
        return fulfilled(args.requestId);
      read += 1;
      if (read === 1) return watch([]);
      if (read === 2) return watch([firstRequest]);
      if (read === 3) return watch([secondRequest]);
      return 401;
    },
    { audience: "/api/mcp/connect" },
  );
  assert.equal(
    await runDraftPickup(config, {
      report: (event) => reports.push(event),
      wait: async () => {},
    }),
    "grant-no-longer-authorised",
  );
  assert.deepEqual(calls, [
    listCall,
    listCall,
    fulfilCall(firstRequest),
    listCall,
    fulfilCall(secondRequest),
    listCall,
  ]);
  assert.deepEqual(reports, [
    "pickup-ready",
    "draft-prepared",
    "draft-prepared",
  ]);
});

test("network, workspace and per-request template mismatches fail before fulfilment", async (t) => {
  const mismatches = [
    { network: "mainnet" },
    { workspaceId: "another-workspace" },
    {
      requests: [
        {
          requestId: firstRequest,
          grantId,
          templateId: differentTemplate,
          status: "pending",
        },
      ],
    },
  ];
  for (const [index, changes] of mismatches.entries()) {
    await t.test(`binding mismatch ${index + 1}`, async (subtest) => {
      const { config, calls } = await wireMcp(subtest, () =>
        watch([firstRequest], changes),
      );
      assert.equal(
        await runDraftPickup(config, { wait: async () => {} }),
        "unexpected-workspace-grant-or-template",
      );
      assert.deepEqual(calls, [listCall]);
    });
  }
});

test("lost results reconcile through the same queue and retry only a still-pending request", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const reports = [];
  let read = 0;
  let secondRetries = 0;
  const { config, calls } = await wireMcp(t, (name, { requestId }) => {
    if (name === "list_agent_draft_requests") {
      read += 1;
      if (read === 1) return watch([firstRequest, secondRequest]);
      if (read === 2) return watch([secondRequest]);
      return { ...structured({ code: "forbidden" }), isError: true };
    }
    if (requestId === firstRequest) return null;
    secondRetries += 1;
    return secondRetries === 1
      ? { ...structured({ code: "unavailable" }), isError: true }
      : fulfilled(requestId);
  });
  assert.equal(
    await runDraftPickup(config, {
      report: (event) => reports.push(event),
      wait: async (ms) => t.mock.timers.tick(ms),
    }),
    "grant-no-longer-authorised",
  );
  assert.deepEqual(calls, [
    listCall,
    fulfilCall(firstRequest),
    fulfilCall(secondRequest),
    listCall,
    fulfilCall(secondRequest),
    listCall,
  ]);
  assert.deepEqual(reports, [
    "pickup-ready",
    "draft-outcome-pending-readback",
    "draft-outcome-pending-readback",
    "draft-prepared",
  ]);
});

test("a stopped worker never fulfils from a previously returned ready lease", async (t) => {
  const controller = new AbortController();
  const { config, calls } = await wireMcp(t, () => watch([firstRequest]));
  assert.equal(
    await runDraftPickup(config, {
      signal: controller.signal,
      report: () => controller.abort(),
    }),
    "pickup-stopped",
  );
  assert.deepEqual(calls, [listCall]);
});

test("an expired ready lease cannot authorise fulfilment", async (t) => {
  let read = 0;
  const { config, calls } = await wireMcp(t, (name) => {
    assert.equal(name, "list_agent_draft_requests");
    read += 1;
    return read === 1
      ? watch([firstRequest], { pickupReadyUntil: Date.now() - 1 })
      : 403;
  });
  assert.equal(
    await runDraftPickup(config, { wait: async () => {} }),
    "grant-no-longer-authorised",
  );
  assert.deepEqual(calls, [listCall, listCall]);
});
