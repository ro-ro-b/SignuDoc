import { progressView } from "@/lib/workspace-progress/display";
import { WorkspaceAgreement } from "@/components/workspace/workspace-agreement";
import { postQuantumSigningCopy } from "@/components/products/product-content";
import { requiresPostQuantumSeal } from "@/lib/utils/env";

// One of the workspace's agreements. Which workspace it belongs to is
// checked by every request the page makes: another workspace's reads as
// not found.

type AgreementPageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ progress?: string | string[] }>;
};

export default async function WorkspaceAgreementPage({
  params,
  searchParams,
}: AgreementPageProps) {
  const { id } = await params;

  return (
    <WorkspaceAgreement
      initialProgress={progressView((await searchParams).progress)}
      id={id}
      key={id}
      postQuantumCopy={postQuantumSigningCopy(
        "agreements",
        process.env.DUAL_WORKSPACE_NETWORK === "mainnet",
        requiresPostQuantumSeal(),
      )}
    />
  );
}
