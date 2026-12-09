import { ReceivingDesk } from "@/components/agent-outcomes/receiving-desk";
import { studioOwner } from "../agent-reviews/studio-owner";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ request?: string }>;
}) {
  const w = await studioOwner();
  if (!w)
    return (
      <p role="alert" className="notice notice-warning">
        Your workspace is temporarily unavailable.
      </p>
    );
  const selected = (await searchParams).request;
  return (
    <ReceivingDesk
      key={w.id}
      workspaceId={w.id}
      workspaceName={w.name}
      selected={typeof selected === "string" ? selected : undefined}
    />
  );
}
