import { WorkspaceContracts } from "@/components/workspace/workspace-contracts";

// The signed agreement register, for the workspace's owner and teammates.
// What it lists is read for the signed-in workspace by every request the
// page makes; nothing here comes from the address bar.

export default function WorkspaceContractsPage() {
  return <WorkspaceContracts />;
}
