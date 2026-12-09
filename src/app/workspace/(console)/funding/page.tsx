import { WorkspaceFunding } from "@/components/workspace/workspace-funding";
import { ownerPageOnly } from "@/lib/dual-workspace/page-session";
import { currentSignuDocApp } from "@/lib/signudoc-app";

export default async function WorkspaceFundingPage() {
  await ownerPageOnly();
  return (
    <WorkspaceFunding
      app={currentSignuDocApp()}
      mainnet={process.env.DUAL_WORKSPACE_NETWORK === "mainnet"}
    />
  );
}
