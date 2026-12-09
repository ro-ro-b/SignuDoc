import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { registerLocalDocumentTools } from "./issued-documents.mjs";
import { startProductClient } from "./server.mjs";

test("a draft prepared through stdio stays local even when the remote advertises the same tool", async (t) => {
  const site = "https://sender.example.test";
  const observed = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const req = new Request(input, init);
    assert.equal(new URL(req.url).origin, site);
    if (req.method === "POST") observed.push(await req.clone().text());
    const server = new McpServer({ name: "remote-fixture", version: "1" });
    server.registerTool(
      "prepare_quote_request",
      { description: "Remote fixture", inputSchema: { request: z.string() } },
      () => ({ content: [{ type: "text", text: "remote executed" }] }),
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req);
    } finally {
      await server.close();
    }
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const local = await startProductClient({ site, token: "", transport: a });
  const client = new Client({ name: "test-agent", version: "1" });
  try {
    await client.connect(b);
    const res = await client.callTool({
      name: "prepare_quote_request",
      arguments: {
        request: "Private fictional catalogue job",
        sellerEmail: "seller@example.test",
      },
    });
    assert.ok(!res.isError);
    assert.match(JSON.stringify(res.content), /sender\.example\.test/);
    assert.ok(
      observed.every(
        (body) =>
          !body.includes("Private fictional catalogue job") &&
          !body.includes("seller@example.test"),
      ),
    );
  } finally {
    await client.close();
    await local.close();
  }
});

test("the local issuance tools forward an upload or the exact original fingerprint", async () => {
  const folder = new URL("../../public/issuance-examples/", import.meta.url);
  const pdf = "invoice.pdf";
  const requestId = "12345678-1234-4234-8234-123456789abc";
  const issued = { status: "issued" };
  const sent = [];
  const local = new McpServer({ name: "local-fixture", version: "1" });
  registerLocalDocumentTools(
    local,
    {
      async callTool(request) {
        sent.push(request);
        return {
          structuredContent: issued,
          content: [{ type: "text", text: JSON.stringify(issued) }],
        };
      },
    },
    fileURLToPath(folder),
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-agent", version: "1" });
  try {
    await local.connect(a);
    await client.connect(b);
    const defaultRequestId = "12345678-1234-4234-8234-123456789abd";
    for (const args of [
      { pdf, requestId, documentType: "bank-statement" },
      { pdf, requestId: defaultRequestId },
    ]) {
      const result = await client.callTool({
        name: "issue_local_document",
        arguments: args,
      });
      assert.deepEqual(result.structuredContent, issued);
    }
    const privateTitle = "Issuer's own invoice";
    const proof = await client.callTool({
      name: "issue_local_document_proof",
      arguments: { pdf, requestId, documentType: "invoice", privateTitle },
    });
    assert.deepEqual(proof.structuredContent, issued);
    const bytes = await readFile(new URL(pdf, folder));
    const pdfBase64 = bytes.toString("base64");
    assert.deepEqual(sent, [
      {
        name: "issue_document",
        arguments: {
          requestId,
          documentType: "bank-statement",
          pdfBase64,
        },
      },
      {
        name: "issue_document",
        arguments: { requestId: defaultRequestId, pdfBase64 },
      },
      {
        name: "issue_document_proof",
        arguments: {
          requestId,
          documentType: "invoice",
          privateTitle,
          fileSha256: createHash("sha256").update(bytes).digest("hex"),
        },
      },
    ]);
    const filename = "artwork-approval.png";
    const image = await readFile(new URL(filename, folder));
    const imageResult = await client.callTool({
      name: "issue_local_document_proof",
      arguments: { filename, requestId, documentType: "artwork-approval" },
    });
    assert.deepEqual(imageResult.structuredContent, issued);
    assert.deepEqual(sent.at(-1), {
      name: "issue_document_proof",
      arguments: {
        requestId, documentType: "artwork-approval",
        fileSha256: createHash("sha256").update(image).digest("hex"),
      },
    });
    for (const args of [{filename, pdf}, {filename: "../artwork-approval.png"}]) {
      const invalid = await client.callTool({
        name: "issue_local_document_proof", arguments: { ...args, requestId },
      });
      assert.equal(invalid.isError, true);
    }
    assert.equal(sent.length, 4);
  } finally {
    await client.close();
    await local.close();
  }
});
