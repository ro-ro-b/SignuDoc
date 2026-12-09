import { WorkspaceNegotiation } from "@/components/workspace/workspace-negotiations";
export default async function NegotiationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <WorkspaceNegotiation orderId={id} />;
}
