import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  northlineExampleCsv,
  northlineExampleRevision,
} from "../agent-reviews/example.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { registerFreightReviewTool } from "./freight-review.ts";

test("connected agents can rehearse supplied rates with the same figures as the workspace", async (t) => {
  const server = new McpServer({ name: "Test Agents", version: "1" });
  const client = new Client({ name: "Test reviewer", version: "1" });
  let permitted = true;
  registerFreightReviewTool(server, async (scope) => {
    assert.equal(scope, "workspace:read");
    if (!permitted)
      throw new TenantError("forbidden", "Sign in to the workspace.", 403);
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = () =>
    client.callTool({
      name: "preview_freight_review",
      arguments: {
        ...northlineExampleCsv,
        carrier: "Fictional carrier",
        revision: northlineExampleRevision,
        limit: 1,
      },
    });
  const response = await call();
  assert.ok(!response.isError);
  const data = response.structuredContent as {
    current: { disputeCents: number };
    preview: { disputeCents: number };
    nextOffset: number;
    rows: unknown[];
  };
  assert.equal(data.current.disputeCents, 146000);
  assert.equal(data.preview.disputeCents, 127600);
  assert.equal(data.nextOffset, 1);
  assert.equal(data.rows.length, 1);
  permitted = false;
  assert.equal((await call()).isError, true);
});
