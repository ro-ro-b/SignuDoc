import { WorkspaceAgreements } from "@/components/workspace/workspace-agreements";
import { postQuantumSigningCopy } from "@/components/products/product-content";
import { requiresPostQuantumSeal } from "@/lib/utils/env";

export default async function WorkspaceAgreementsPage({
  searchParams,
}: {
  searchParams: Promise<{ new?: string | string[] }>;
}) {
  const params = await searchParams;
  return (
    <WorkspaceAgreements
      newRequested={params.new === "1"}
      postQuantumCopy={postQuantumSigningCopy(
        "agreements",
        process.env.DUAL_WORKSPACE_NETWORK === "mainnet",
        requiresPostQuantumSeal(),
      )}
    />
  );
}
