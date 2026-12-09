import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { withTransaction } from "@/lib/db/connection";
import { tenantRead } from "@/lib/dual-tenant/http";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";
import {
  readAgreementProgress,
  sealedAgreementRelationHash,
} from "@/lib/workspace-progress/agreements-read";
import { readRelatedWorkspaceJobs } from "@/lib/workspace-progress/related";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return tenantRead(request, {
    category: "dual_tenant_progress_agreements",
    run: ({ context, presence }) =>
      withTransaction(async (db) => {
        await db.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
        );
        const network = workspaceNetwork(context.transport.bases);
        const record = await readAgreementProgress(
          db,
          presence.workspace.id,
          id,
          network,
          { role: presence.role, walletId: presence.session.row.walletId },
          context.now(),
        );
        const sha256 =
          presence.role === "owner" && privateJobsOrigin()
            ? sealedAgreementRelationHash(record)
            : undefined;
        const related = sha256
          ? await readRelatedWorkspaceJobs(
              db,
              presence.workspace.id,
              presence.workspace.organizationId,
              id,
              sha256,
            )
          : [];
        return related.length
          ? { record, network, related }
          : { record, network };
      }, context.database),
  });
}
