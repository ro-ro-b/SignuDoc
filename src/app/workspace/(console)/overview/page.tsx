import { WorkspaceOverview } from "@/components/workspace/workspace-overview";
import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { ownerPageOnly } from "@/lib/dual-workspace/page-session";
import { currentSignuDocApp } from "@/lib/signudoc-app";

export default async function WorkspaceOverviewPage() {
  await ownerPageOnly();

  return (
    <WorkspaceOverview
      showAgentJobs={!currentSignuDocApp() && Boolean(privateJobsOrigin())}
    />
  );
}
