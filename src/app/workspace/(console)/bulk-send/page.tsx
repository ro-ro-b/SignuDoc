import { WorkspaceBulkSend } from "@/components/workspace/workspace-bulk-send";
import { ownerPageOnly } from "@/lib/dual-workspace/page-session";

export default async function WorkspaceBulkSendPage({
  searchParams,
}: {
  searchParams: Promise<{
    batch?: string | string[];
    attempt?: string | string[];
  }>;
}) {
  await ownerPageOnly();
  const query = await searchParams;
  return (
    <WorkspaceBulkSend
      initialBatchId={typeof query.batch === "string" ? query.batch : null}
      initialAttempt={typeof query.attempt === "string" ? query.attempt : null}
    />
  );
}
