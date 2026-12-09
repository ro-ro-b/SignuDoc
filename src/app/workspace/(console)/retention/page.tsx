import { WorkspaceRetention } from "@/components/workspace/workspace-retention";
import { ownerPageOnly } from "@/lib/dual-workspace/page-session";

// The owner's document retention: how long finished agreements are kept.

export default async function WorkspaceRetentionPage() {
  await ownerPageOnly();

  return <WorkspaceRetention />;
}
