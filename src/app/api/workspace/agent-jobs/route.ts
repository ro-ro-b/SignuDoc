import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { listPrivateJobActivity } from "@/lib/private-agent-room/store";
import { issuePrivateRequest } from "@/lib/agent-job-requests/issue";

export const maxDuration = 30;
export const dynamic = "force-dynamic";
export function GET(request: Request) {
  if (!privateJobsOrigin()) return new Response(null, { status: 404 });
  return tenantOwnerRead(request, {
    category: "private_job_list",
    run: async ({ context, presence }) => ({
      workspaceId: presence.workspace.id,
      jobs: await listPrivateJobActivity(context, presence.workspace.id),
    }),
  });
}
export function POST(request: Request) {
  if (!privateJobsOrigin()) return new Response(null, { status: 404 });
  return tenantWrite(request, {
    category: "private_job_create",
    maxBodyBytes: 36_000,
    run: (input) => issuePrivateRequest(input),
  });
}
