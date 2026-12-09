import { WorkspaceList } from "@/components/workspace/workspace-lists";
import { ownerPageOnly } from "@/lib/dual-workspace/page-session";

export default async function WorkspaceObjectsPage() {
  await ownerPageOnly();

  return <WorkspaceList kind="objects" />;
}
