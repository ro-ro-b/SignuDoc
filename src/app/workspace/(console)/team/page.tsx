import { EnterprisePolicySettings } from "@/components/workspace/workspace-enterprise";
import { WorkspaceTeam } from "@/components/workspace/workspace-team";
import { ownerPageOnly } from "@/lib/dual-workspace/page-session";

// The owner's team: who is in the workspace, and inviting a teammate.

export default async function WorkspaceTeamPage() {
  await ownerPageOnly();

  return (
    <>
      <WorkspaceTeam />
      <EnterprisePolicySettings />
    </>
  );
}
