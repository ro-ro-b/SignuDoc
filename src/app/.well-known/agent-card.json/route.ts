import { a2aAgentCard, a2aPublicHeaders } from "@/lib/a2a/protocol";
import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET() {
  const origin = privateJobsOrigin();
  return origin
    ? Response.json(a2aAgentCard(origin), { headers: a2aPublicHeaders })
    : new Response(null, { status: 404 });
}
