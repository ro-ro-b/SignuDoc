import type { Metadata } from "next";

import { WorkspaceQuoteDraft } from "@/components/workspace/workspace-quote-draft";

export const metadata: Metadata = { title: "Create without a PDF" };

export default function WorkspaceQuoteDraftPage() {
  return <WorkspaceQuoteDraft />;
}
