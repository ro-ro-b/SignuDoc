import { WorkspaceJobCard } from "@/components/workspace/workspace-jobs";

export default async function WorkspaceJobPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <WorkspaceJobCard id={id} key={id} />;
}
