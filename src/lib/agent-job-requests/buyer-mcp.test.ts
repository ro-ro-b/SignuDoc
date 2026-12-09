import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { handleStatelessMcp } from "../agent-quote-mcp/transport.ts";
import {
  decodeRequestDraft,
  origin,
  registerRequestDraftTool,
} from "../../../scripts/agent-private-jobs/request-draft.mjs";
test("buyer's hosted connector creates a private review link without sending or claiming a job", async () => {
  const endpoint = new URL("/api/agent-jobs/mcp", origin);
  const client = new Client({ name: "buyer-test", version: "1" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: (url, options) =>
      handleStatelessMcp(new Request(url, options), () => {
        const server = new McpServer({ name: "draft-only", version: "1" });
        registerRequestDraftTool(server, z);
        return server;
      }, origin),
  });
  try {
    await client.connect(transport);
    assert.deepEqual(
      (await client.listTools()).tools.map((t) => t.name),
      ["prepare_quote_request"],
    );
    const result = await client.callTool({
      name: "prepare_quote_request",
      arguments: {
        request: "Check our catalogue",
        sellerName: "Wattle Studio",
        sellerEmail: "wattle@example.test",
      },
    });
    assert(!result.isError);
    const draft = result.structuredContent;
    assert(draft && typeof draft === "object" && "reviewUrl" in draft);
    assert.equal(typeof draft.reviewUrl, "string");
    const url = new URL(String(draft.reviewUrl));
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, "/agent-jobs/request");
    assert.equal(url.search, "");
    assert.equal(
      decodeRequestDraft(url.hash.slice(7)).sellerName,
      "Wattle Studio",
    );
    const over = await client.callTool({
      name: "prepare_quote_request",
      arguments: { request: "Review records", send: true },
    });
    assert(over.isError);
  } finally {
    await client.close();
  }
});

test("a dedicated Agents alias advertises its own A2A and draft review URLs", async (t) => {
  const host = "https://agents.example.test";
  const oldAppUrl = process.env.APP_URL;
  process.env.APP_URL = host;
  t.after(() => {
    if (oldAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = oldAppUrl;
  });
  const source = new URL("../../", import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith("@/"))
        return next(new URL(specifier.slice(2) + ".ts", source).href, context);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { GET: card } =
    await import("../../app/.well-known/agent-card.json/route.ts");
  const { GET: extension } =
    await import("../../app/api/a2a/extensions/private-jobs/v1/route.ts");
  const { POST: buyer } = await import("../../app/api/agent-jobs/mcp/route.ts");
  const [agentCard, agentExtension] = await Promise.all([
    card().json(),
    extension().json(),
  ]);
  assert.equal(agentCard.supportedInterfaces[0].url, host + "/api/a2a");
  assert.equal(
    agentCard.capabilities.extensions[0].uri,
    host + "/api/a2a/extensions/private-jobs/v1",
  );
  assert.equal(agentExtension.endpoint, host + "/api/a2a");
  const endpoint = new URL("/api/agent-jobs/mcp", host);
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: (url, options) => Promise.resolve(buyer(new Request(url, options))),
  });
  const client = new Client({ name: "buyer-test", version: "1" });
  try {
    await client.connect(transport);
    const result = await client.callTool({
      name: "prepare_quote_request",
      arguments: { request: "Check a fictional catalogue" },
    });
    assert.ok(!result.isError);
    const data = result.structuredContent;
    assert.ok(data && typeof data === "object" && "reviewUrl" in data);
    const review = new URL(String(data.reviewUrl));
    assert.equal(review.origin, host);
    assert.equal(review.pathname, "/agent-jobs/request");
    assert.equal(review.search, "");
    assert.equal(
      decodeRequestDraft(review.hash.slice("#draft=".length)).request,
      "Check a fictional catalogue",
    );
    assert.equal(
      (
        await buyer(
          new Request(new URL(endpoint.pathname, origin), { method: "POST" }),
        )
      ).status,
      403,
    );
  } finally {
    await client.close();
  }
});
