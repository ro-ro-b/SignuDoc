import { tenantRead } from "@/lib/dual-tenant/http";
import { listWorkspaceJobs } from "@/lib/job-handoff/booking";

export async function GET(request: Request) {
  return tenantRead(request, {
    category: "workspace_jobs",
    run: ({ context, presence }) =>
      listWorkspaceJobs(context.database, presence.workspace.id),
  });
}
