import { WorkspaceVerifiedEvents } from "@/components/workspace/workspace-verified-events";
import { ownerPageOnly } from "@/lib/dual-workspace/page-session";
export default async function EventsPage() {
  await ownerPageOnly();
  return <WorkspaceVerifiedEvents />;
}
