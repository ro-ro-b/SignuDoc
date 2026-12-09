import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerRequestDraftTool } from "../../../../../scripts/agent-private-jobs/request-draft.mjs";
import { handleStatelessMcp } from "@/lib/agent-quote-mcp/transport";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export function POST(request: Request) {
  const origin = privateJobsOrigin();
  if (!origin) return new Response(null, {status: 404});
  return handleStatelessMcp(request, () => {
    const server = new McpServer(
      { name: "signudoc-buyer-requests", version: "1.0.0" },
      {
        instructions:
          "Prepare a draft for its owner to review in the workspace. The private link contains the draft. Share it only with the requesting buyer.",
      },
    );
    registerRequestDraftTool(server, z, origin);
    return server;
  }, origin);
}
export {
  POST as GET,
  POST as HEAD,
  POST as OPTIONS,
  POST as PUT,
  POST as DELETE,
  POST as PATCH,
};
