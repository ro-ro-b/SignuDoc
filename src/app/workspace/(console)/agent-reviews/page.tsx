import { WorkStudio } from "@/components/agent-workbench/work-studio";
import { studioOwner } from "./studio-owner";

export default async function WorkStudioPage() {
  const workspace = await studioOwner();
  if (!workspace)
    return (
      <p role="alert" className="notice notice-warning">
        Your workspace is temporarily unavailable.
      </p>
    );
  return (
    <WorkStudio
      key={workspace.id}
      workspaceId={workspace.id}
      workspaceName={workspace.name}
    />
  );
}
