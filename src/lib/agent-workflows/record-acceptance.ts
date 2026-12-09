import { queryOne, type DbExecutor } from "../db/connection.ts";
import {
  authorizeMainnetOperation,
  mainnetOperationDigest,
} from "../dual-tenant/mainnet-authority.ts";
import { recordAccepted } from "../agent-pilot-dual/issue.ts";
import {
  acceptedWorkflowClaim,
  checkWorkflowAnswer,
  privateWorkflowNativeInput,
  privateWorkflowProof,
  workflowNativeInput,
  workflowProof,
} from "./native-proof.ts";
import { reservePrivateWorkflowSalt } from "../agent-pilot-dual/journal.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  hasPairedReviewBuyer,
  readBuyerFile,
  readPrivateJob,
} from "../private-agent-room/store.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";

export async function recordWorkflowAcceptance(
  input: {
    context: TenantContext;
    presence: SenderPresence;
    body: Record<string, unknown>;
    preserveSubmittedMint?: boolean;
  },
  jobId: string,
  writeGuard?: <T>(run: (db: DbExecutor) => Promise<T>) => Promise<T>,
) {
  const { presence, body, preserveSubmittedMint } = input;
  let { context } = input;
  if (
    Object.keys(body).some((key) => key !== "feeDigest") ||
    (body.feeDigest !== undefined && typeof body.feeDigest !== "string")
  )
    throw new TenantError(
      "invalid_request",
      "The proof is derived from the accepted job.",
      400,
    );
  const workspace = presence.workspace;
  if (
    !writeGuard &&
    (await hasPairedReviewBuyer(context.database, workspace.id, jobId))
  )
    throw new TenantError(
      "forbidden",
      "Use the approved buyer connection to record this review receipt.",
      403,
    );
  const withWriteAuthority = writeGuard ?? ((run) => run(context.database));
  const claim = acceptedWorkflowClaim(
    await readPrivateJob(context, workspace.id, jobId),
  );
  if (
    !workspace.walletAddress ||
    claim.authority.organizationId !== workspace.organizationId ||
    claim.authority.ownerWalletId !== workspace.walletId
  )
    throw new TenantError(
      "forbidden",
      "This acceptance belongs to another workspace authority.",
      403,
    );
  const file = await readBuyerFile(
    context,
    workspace.id,
    jobId,
    claim.delivery.requestId,
  );
  await checkWorkflowAnswer(claim, Buffer.from(file.contentBase64, "base64"));
  // Preserve the exact native intent of an earlier release, even when
  // its mint response is still pending. reserve() also binds this choice
  // atomically before any network write during a rolling deployment.
  const legacyIntent =
    !claim.workflow.receiptVisibility &&
    (await queryOne(
      context.database,
      `select 1 from public.dual_agent_pilot_jobs
       where workspace_id=$1 and run_id=$2 and catalogue_job_id='workflow-review'
         and not (input ? 'kind')`,
      [workspace.id, claim.jobId],
    ));
  const network =
    context.transport.bases.network === "mainnet"
      ? "Dual Mainnet"
      : "Dual Sandbox";
  if (legacyIntent && network === "Dual Sandbox") {
    const native = await recordAccepted(
      context,
      presence,
      workflowNativeInput(claim),
      writeGuard,
      { preserveSubmittedMint },
    );
    return { proof: workflowProof(workspace.walletAddress, claim, native) };
  }
  const salt = await withWriteAuthority((db) =>
    reservePrivateWorkflowSalt(context, workspace.id, claim.jobId, db),
  );
  const intent = privateWorkflowNativeInput(
    claim,
    workspace.walletAddress,
    salt,
    network,
  );
  if (network === "Dual Mainnet") {
    const scope = {
      workspaceId: workspace.id,
      organizationId: claim.authority.organizationId,
      ownerAddress: workspace.walletAddress,
      walletId: claim.authority.ownerWalletId,
    };
    const operation = "agent-workflow:record-acceptance";
    const digest = mainnetOperationDigest(scope, operation, intent);
    if (!body.feeDigest)
      return {
        feeReview: {
          digest,
          fingerprint: intent.fingerprint,
          jobId,
          organization: workspace.organizationName,
        },
      };
    context = await authorizeMainnetOperation(
      context,
      scope,
      operation,
      intent,
      { presence, digest: String(body.feeDigest) },
    );
  }
  const native = await recordAccepted(context, presence, intent, writeGuard, {
    preserveSubmittedMint,
  });
  return {
    proof: privateWorkflowProof(
      workspace.walletAddress,
      claim,
      salt,
      native,
      network,
    ),
  };
}
