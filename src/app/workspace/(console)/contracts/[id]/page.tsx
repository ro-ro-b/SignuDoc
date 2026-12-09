import { progressView } from "@/lib/workspace-progress/display";
import { WorkspaceContract } from "@/components/workspace/workspace-contract";

// One signed agreement of the register. Which workspace it belongs to is
// checked by every request the page makes: another workspace's, or one not
// signed and published, reads as not found.

type ContractPageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ progress?: string | string[] }>;
};

export default async function WorkspaceContractPage({
  params,
  searchParams,
}: ContractPageProps) {
  const { id } = await params;

  return (
    <WorkspaceContract
      initialProgress={progressView((await searchParams).progress)}
      id={id}
      key={id}
    />
  );
}
