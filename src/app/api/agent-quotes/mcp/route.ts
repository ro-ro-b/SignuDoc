import { handleQuoteMcp } from "@/lib/agent-quote-mcp/transport";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(request: Request) {
  return handleQuoteMcp(request);
}

// Stateless JSON responses only. A client probing for an SSE stream or
// terminating a session receives a 405 with the supported method.
export {
  POST as GET,
  POST as DELETE,
  POST as HEAD,
  POST as PUT,
  POST as PATCH,
  POST as OPTIONS,
};
