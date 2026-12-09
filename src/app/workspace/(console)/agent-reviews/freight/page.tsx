import Link from "next/link";
import { FreightReviewWorkspace } from "@/components/agent-reviews/freight-review-workspace";
import { studioOwner } from "../studio-owner";

export default async function FreightReviewPage() {
  const workspace = await studioOwner();
  if (!workspace)
    return (
      <p role="alert" className="notice notice-warning">
        Your workspace is temporarily unavailable.
      </p>
    );
  return (
    <div className="space-y-4">
      <Link className="text-sm underline" href="/workspace/agent-reviews">
        Back to work studio
      </Link>
      <FreightReviewWorkspace
        key={workspace.id}
        workspaceId={workspace.id}
        workspaceName={workspace.name}
      />
    </div>
  );
}
