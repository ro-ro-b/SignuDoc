import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createProductServer } from "../server.ts";
import { cardUri } from "./register.ts";

test("each Sandbox product serves its own cards and a data-free interactive resource", async (t) => {
  const apps = {
    issuance: ["prepare_document_issuance", "show_issued_document"],
    agreements: ["show_agreement"],
    agents: [
      "compare_attached_quote",
      "draft_quote_re_review",
      "show_agent_job",
      "show_purchase_changes",
    ],
    combined: [],
  };
  const oldApp = process.env.SIGNUDOC_APP;
  t.after(() => {
    if (oldApp === undefined) delete process.env.SIGNUDOC_APP;
    else process.env.SIGNUDOC_APP = oldApp;
  });
  for (const [app, cards] of Object.entries(apps)) {
    process.env.SIGNUDOC_APP = app === "combined" ? "" : app;
    for (const network of ["sandbox", "mainnet"] as const) {
      const origin = "https://signudoc-" + app + "-" + network + ".vercel.app";
      const server = createProductServer(new Request(origin + "/api/mcp"), {
        origin,
        network,
      });
      const client = new Client({ name: "chat-card-check", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(a);
        await client.connect(b);
        const { tools } = await client.listTools();
        const rendered = tools.filter(
          (tool) => tool._meta?.["openai/outputTemplate"] === cardUri,
        );
        assert.deepEqual(
          rendered.map((t) => t.name).sort(),
          network === "sandbox" ? [...cards].sort() : [],
        );
        if (!rendered.length) {
          assert.equal(client.getServerCapabilities()?.resources, undefined);
          continue;
        }
        const { resources } = await client.listResources();
        assert.ok(resources.some((r) => r.uri === cardUri));
        const { contents } = await client.readResource({ uri: cardUri });
        const previous = await client.readResource({
          uri: "ui://signudoc/sandbox/record-v1.html",
        });
        assert.equal(contents[0].mimeType, "text/html;profile=mcp-app");
        assert.ok("text" in contents[0]);
        assert.ok("text" in previous.contents[0]);
        assert.equal(previous.contents[0].text, contents[0].text);
        assert.match(contents[0].text, /ui\/initialize/);
        for (const tool of rendered) {
          assert.deepEqual(tool._meta?.ui, { resourceUri: cardUri });
          assert.equal(tool.annotations?.readOnlyHint, true);
          const attachmentTool =
            tool.name === "compare_attached_quote" ||
            tool.name === "draft_quote_re_review";
          if (attachmentTool) {
            assert.deepEqual(tool._meta?.["openai/fileParams"], ["file"]);
            assert.equal(tool.outputSchema?.type, "object");
            const input = tool.inputSchema.properties?.file as {
              properties: Record<string, object>;
              required: string[];
            };
            assert.deepEqual(Object.keys(input.properties).sort(), [
              "download_url",
              "file_id",
              "file_name",
              "mime_type",
            ]);
            assert.deepEqual(input.required, ["download_url", "file_id"]);
          }
          const result = (await client.callTool({
            name: tool.name,
            arguments: attachmentTool
              ? {
                  reference: "PUR-00003",
                  file: {
                    download_url:
                      "https://files.oaiusercontent.com/file_example",
                    file_id: "file_example",
                  },
                }
              : tool.name === "show_purchase_changes"
                ? { reference: "PUR-00003" }
                : {},
          })) as CallToolResult;
          if (tool.name === "show_issued_document") {
            assert.ok(!result.isError);
            const card = result.structuredContent?.card as {
              status: string;
              links: { url: string }[];
            };
            assert.equal(card.status, "Awaiting file");
            assert.equal(new URL(card.links[0].url).origin, origin);
          } else {
            assert.equal(result.isError, true);
            assert.equal(result.structuredContent?.card, undefined);
          }
        }
      } finally {
        await client.close();
        await server.close();
      }
    }
  }
});
