import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { briefsEnabled, readBrief } from "../agent-briefs/store.ts";
import { readLimitedBody } from "../utils/limited-body.ts";
import {
  createQuoteServer,
  quoteOrigin,
  type ReadVerifiedBrief,
} from "./server.ts";

const maxBodyBytes = 64 * 1024;
const noStore = { "cache-control": "private, no-store" };

function rpcError(
  status: number,
  code: number,
  message: string,
  headers?: Record<string, string>,
) {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code, message } },
    { status, headers: { ...noStore, ...headers } },
  );
}

function trustedRequest(request: Request, url: URL, expectedOrigin: string) {
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  return (
    url.origin === expectedOrigin &&
    (host === null || host.toLowerCase() === url.host) &&
    (origin === null || origin === url.origin)
  );
}

export async function handleQuoteMcp(
  request: Request,
  readVerifiedBrief: ReadVerifiedBrief = readBrief,
) {
  return handleStatelessMcp(request, () => createQuoteServer(readVerifiedBrief));
}

export async function handleStatelessMcp(
  request: Request,
  makeServer: () => ReturnType<typeof createQuoteServer>,
  privateOrigin?: string,
  messageLimit = maxBodyBytes,
) {
  if (!privateOrigin && !briefsEnabled())
    return rpcError(404, -32000, "The agent Sandbox is unavailable.");
  const url = new URL(request.url);
  if (!trustedRequest(request, url, privateOrigin ?? quoteOrigin))
    return rpcError(403, -32000, "Untrusted request origin or host.");
  if (url.search || url.hash)
    return rpcError(
      400,
      -32600,
      "Use the public connector URL without parameters.",
    );
  if (request.method !== "POST")
    return rpcError(405, -32000, "Use POST for this stateless connector.", {
      Allow: "POST",
    });

  // A single bounded message avoids batch amplification and keeps public reads
  // independent. The SDK handles MCP negotiation, content types and dispatch.
  if (Number(request.headers.get("content-length")) > messageLimit) {
    return rpcError(413, -32000, "The MCP message is too large.");
  }
  let message: unknown;
  try {
    const bytes = await readLimitedBody(request, messageLimit);
    if (!bytes) return rpcError(413, -32000, "The MCP message is too large.");
    message = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return rpcError(400, -32700, "Send a UTF-8 JSON-RPC message.");
  }
  if (
    message === null ||
    typeof message !== "object" ||
    Array.isArray(message)
  ) {
    return rpcError(400, -32600, "Send one JSON-RPC message per request.");
  }

  // A stateless SDK transport and server belong to exactly one HTTP request.
  const server = makeServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request, {
      parsedBody: message,
    });
    response.headers.set("cache-control", noStore["cache-control"]);
    return response;
  } finally {
    await server.close();
  }
}
