import { withTenantWorkDeadline } from "@/lib/dual-tenant/context";
import { tenantRead, tenantWrite } from "@/lib/dual-tenant/http";
import {
  readWorkspaceJob,
  updateWorkspaceJob,
} from "@/lib/job-handoff/booking";

export const maxDuration = 60;

type JobRoute = { params: Promise<{ id: string }> };

export async function GET(request: Request, route: JobRoute) {
  const { id } = await route.params;
  return tenantRead(request, {
    category: "workspace_job",
    limits: { read: 20 },
    run: ({ context, presence }) =>
      readWorkspaceJob(
        withTenantWorkDeadline(context, context.now() + 45_000),
        presence.workspace.id,
        id,
        presence.role === "owner",
      ),
  });
}

export async function POST(request: Request, route: JobRoute) {
  const { id } = await route.params;
  return tenantWrite(request, {
    category: "workspace_job",
    run: async ({ body, context, presence }) => ({
      booking: await updateWorkspaceJob(
        withTenantWorkDeadline(context, context.now() + 45_000),
        presence,
        id,
        body,
      ),
    }),
  });
}
