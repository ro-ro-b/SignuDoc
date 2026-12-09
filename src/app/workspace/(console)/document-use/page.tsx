import { SupplierQuotes } from "@/components/document-use/supplier-quotes";
import { studioOwner } from "../agent-reviews/studio-owner";

export const metadata = { title: "Quote revisions" };

export default async function SupplierQuotesPage() {
  const workspace = await studioOwner();
  if (!workspace)
    return (
      <p role="alert" className="notice notice-warning">
        Your workspace is temporarily unavailable.
      </p>
    );
  return (
    <SupplierQuotes
      key={workspace.id}
      workspaceId={workspace.id}
      workspaceName={workspace.name}
    />
  );
}
