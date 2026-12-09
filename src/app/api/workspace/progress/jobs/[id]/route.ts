import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { withTransaction } from "@/lib/db/connection";
import { tenantOwnerRead } from "@/lib/dual-tenant/http";
import { NO_STORE } from "@/lib/dual-workspace/http";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";
import { readPrivateJobProgress } from "@/lib/private-agent-room/store";
import {
  readAgreementProgress,
  sealedAgreementRelationHash,
} from "@/lib/workspace-progress/agreements-read";
import { projectJobProgress } from "@/lib/workspace-progress/jobs";
import { readRelatedWorkspaceAgreements } from "@/lib/workspace-progress/related";

export const dynamic = "force-dynamic";

export function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!privateJobsOrigin())
    return new Response(null, { status: 404, headers: NO_STORE });

  return tenantOwnerRead(request, {
    category: "private_job_progress",
    run: async ({ context, presence }) => {
      const { id } = await params;
      const network = workspaceNetwork(context.transport.bases);
      const workspace = presence.workspace;
      return withTransaction(async (db) => {
        await db.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
        );
        const job = await readPrivateJobProgress(context, workspace, id, db);
        const related = await readRelatedWorkspaceAgreements(
          db,
          workspace.id,
          job,
          async (candidate) => {
            const agreement = await readAgreementProgress(
              db,
              workspace.id,
              candidate.id,
              network,
              { role: "owner", walletId: workspace.walletId },
              context.now(),
            );
            if (sealedAgreementRelationHash(agreement) === candidate.sha256)
              return agreement;
          },
        );
        return {
          record: projectJobProgress(job),
          network,
          ...(related.length ? { related } : {}),
        };
      }, context.database);
    },
  });
}
