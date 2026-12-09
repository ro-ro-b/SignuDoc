import { OutcomeStudio } from "@/components/agent-outcomes/outcome-studio";
import { studioOwner } from "../agent-reviews/studio-owner";
export default async function Page() {
  const w = await studioOwner();
  if (!w)
    return (
      <p role="alert" className="notice notice-warning">
        Your workspace is temporarily unavailable.
      </p>
    );
  return <OutcomeStudio key={w.id} workspaceId={w.id} workspaceName={w.name} />;
}
