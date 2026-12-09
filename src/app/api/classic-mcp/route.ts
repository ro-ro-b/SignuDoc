import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { handleStatelessMcp } from "@/lib/agent-quote-mcp/transport";
import { trustedClassicMcpOrigin } from "@/lib/classic-mcp/installation";
import { registerClassicMcpTools } from "@/lib/classic-mcp/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export async function POST(request: Request) {
  const installation = trustedClassicMcpOrigin(request);
  if (!installation)
    return new Response(null, {
      status: 404,
      headers: { "cache-control": "private, no-store" },
    });
  return handleStatelessMcp(
    request,
    () => {
      const server = new McpServer({
        name: "signudoc-classic",
        version: "1.0.0",
      });
      registerClassicMcpTools(server, request);
      return server;
    },
    installation.origin,
  );
}
