import { tenantWrite } from "@/lib/dual-tenant/http";
import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { NO_STORE } from "@/lib/dual-workspace/http";
import { recordWorkflowAcceptance } from "@/lib/agent-workflows/record-acceptance";

export async function POST(
  request: Request,
  route: { params: Promise<{ jobId: string }> },
) {
  if (!privateJobsOrigin())
    return new Response(null, { status: 404, headers: NO_STORE });
  const { jobId } = await route.params;
  return tenantWrite(request, {
    category: "workflow_acceptance_proof",
    run: (input) => recordWorkflowAcceptance(input, jobId),
  });
}
