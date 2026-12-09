#!/usr/bin/env node
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  privateSellerClient,
  registerPrivateSellerTools,
} from "../agent-private-jobs/seller-tools.mjs";
import { verifyLocalAgreement } from "./verify.mjs";
import { registerLocalDocumentTools } from "./issued-documents.mjs";
import { registerRequestDraftTool } from "../agent-private-jobs/request-draft.mjs";

const localSandbox = "http://localhost:3002";
const metadata = { name: "signudoc-local", version: "1.0.0" };
const client = () => new Client(metadata);
export async function startProductClient({
  site = process.env.SIGNUDOC_ORIGIN ?? localSandbox,
  token = process.env.SIGNUDOC_MCP_TOKEN,
  documentDir = process.env.SIGNUDOC_DOCUMENT_DIR,
  transport = new StdioServerTransport(),
} = {}) {
  const url = new URL(site);
  const loopback =
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.origin !== site || (!loopback && url.protocol !== "https:"))
    throw Error(
      "Configure the canonical HTTPS installation origin, or a loopback development server.",
    );
  const remote = client();
  const connection = new StreamableHTTPClientTransport(
    new URL("/api/mcp", site),
    {
      requestInit: {
        redirect: "error",
        ...(token ? { headers: { Authorization: "Bearer " + token } } : {}),
      },
      fetch: (input, init) => {
        if (
          new URL(input instanceof Request ? input.url : input).origin !== site
        )
          throw Error("The installation changed during connection.");
        return fetch(input, { ...init, redirect: "error" });
      },
    },
  );
  await remote.connect(connection);
  const localJobs =
    url.protocol === "https:"
      ? privateSellerClient({ installationOrigin: site })
      : null;
  const local = new McpServer(metadata);
  if (localJobs) {
    registerRequestDraftTool(local, z, site);
    registerPrivateSellerTools(local, z, localJobs);
  }
  if (documentDir && (site === localSandbox || loopback))
    registerLocalDocumentTools(local, remote, resolve(documentDir));
  if (documentDir)
    local.registerTool(
      "verify_local_sealed_pdf",
      {
        description:
          "Verify a sealed PDF with the installation and Dual without uploading the files, then check for a later signed version. Use file names in the operator-selected document folder and either a holder receipt or a public agreement reference.",
        inputSchema: z.strictObject({
          pdf: z.string().max(255),
          holderReceipt: z.string().max(255).optional(),
          trustedReceiptSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional().describe("SHA-256 of the exact receipt file obtained through a separately trusted channel. Allows direct verification with Dual when the issuer is unavailable."),
          publicReference: z
            .string()
            .regex(/^SDT-[0-9A-Z]{12}$/)
            .optional(),
        }),
        annotations: {
          readOnlyHint: true,
          openWorldHint: true,
          idempotentHint: true,
          destructiveHint: false,
        },
      },
      async (args) => {
        const value = await verifyLocalAgreement({
          ...args,
          root: resolve(documentDir),
          site,
        });
        return {
          structuredContent: value,
          content: [{ type: "text", text: JSON.stringify(value) }],
        };
      },
    );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await local.connect(a);
  const localClient = client();
  await localClient.connect(b);
  const tools = new Map();
  // Drafts and holder/seller operations with a local implementation stay local.
  for (const source of [localClient, remote]) {
    let cursor;
    do {
      const page = await source.listTools(cursor ? { cursor } : undefined);
      for (const tool of page.tools)
        if (!tools.has(tool.name)) tools.set(tool.name, { source, tool });
      cursor = page.nextCursor;
    } while (cursor);
  }
  const server = new Server(metadata, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...tools.values()].map((x) => x.tool),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const target = tools.get(req.params.name);
    if (!target)
      return {
        isError: true,
        content: [{ type: "text", text: "Unknown SignuDoc tool." }],
      };
    return target.source.callTool(
      { name: req.params.name, arguments: req.params.arguments },
      undefined,
      { timeout: 120000 },
    );
  });
  server.onclose = () => {
    void Promise.allSettled([
      remote.close(),
      localClient.close(),
      local.close(),
    ]);
  };
  await server.connect(transport);
  return server;
}
if (import.meta.main)
  startProductClient().catch(() => {
    console.error(
      "SignuDoc could not connect. Check the installation address and client configuration.",
    );
    process.exitCode = 1;
  });
