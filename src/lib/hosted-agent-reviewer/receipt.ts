import { createPublicReader } from "../agent-pilot-dual/issue.ts";
import {
  nativeReceiptSchema,
  templateName,
  type Receipt,
} from "../agent-pilot-dual/native.ts";
import type { JournalRow } from "../agent-pilot-dual/journal.ts";
import {
  acceptedWorkflowClaim,
  checkWorkflowAnswer,
  privateWorkflowNativeInput,
  privateWorkflowProof,
  verifyWorkflowProof,
  type WorkflowClaim,
} from "../agent-workflows/native-proof.ts";
import { queryOne } from "../db/connection.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { uuid } from "../private-agent-room/protocol.ts";
import { readBuyerFile, readPrivateJob } from "../private-agent-room/store.ts";
import { canonicalJson } from "../utils/canonical-json.ts";

type ReceiptWorkspace = {
  id: string;
  organizationId: string;
  walletId: string;
  walletAddress: string | null;
};

export type HostedReviewerReceipt = {
  network: "Dual Sandbox";
  jobId: string;
  acceptance: WorkflowClaim["acceptance"];
  delivery: { deliveryId: string; sha256: string };
} & (
  | {
      status: "not_published" | "publication_pending" | "readback_pending";
      verified: false;
      receipt: null;
    }
  | {
      status: "verified";
      verified: true;
      receipt: Receipt & { fingerprint: string };
    }
);

const unavailable = () =>
  new TenantError("not_found", "This reviewer receipt is unavailable.", 404);
const mismatch = () =>
  new TenantError(
    "mismatch",
    "The stored reviewer receipt could not be reconciled.",
    409,
  );

/** Verify an exact accepted hosted assignment authorized by the caller's receipt grant. */
export async function verifyHostedReviewerReceipt(
  context: TenantContext,
  workspace: ReceiptWorkspace,
  jobId: string,
): Promise<HostedReviewerReceipt> {
  if (
    workspaceNetwork(context.transport.bases) !== "sandbox" ||
    !uuid.safeParse(jobId).success
  )
    throw unavailable();

  const issuer = workspace.walletAddress?.toLowerCase() ?? null;
  const assignment = await queryOne<{ publicKey: string; version: number }>(
    context.database,
    `select j.hosted_reviewer_key as "publicKey", j.version
       from public.hosted_agent_review_assignments a
       join public.private_agent_jobs j on j.job_id=a.job_id
       join public.dual_workspaces w on w.id=j.workspace_id and w.status='active'
      where a.job_id=$1 and w.id=$2 and w.organization_id=$3 and w.wallet_id=$4
        and lower(w.wallet_address) is not distinct from $5::text
        and j.status='accepted' and not j.workflow_review_revoked
        and j.hosted_reviewer_key=j.seller_key`,
    [jobId, workspace.id, workspace.organizationId, workspace.walletId, issuer],
  );
  if (!assignment) throw unavailable();

  const room = await readPrivateJob(context, workspace.id, jobId);
  if (room.status !== "accepted" || room.workflowReviewRevoked)
    throw unavailable();

  const claim = acceptedWorkflowClaim(room);
  const delivery = room.events.find(
    (event) =>
      event.requestId === claim.delivery.requestId && event.kind === "deliver",
  );
  if (
    claim.jobId !== jobId ||
    claim.acceptance.version !== room.version ||
    room.version !== assignment.version ||
    claim.authority.organizationId !== workspace.organizationId ||
    claim.authority.ownerWalletId !== workspace.walletId ||
    claim.workflow.receiptVisibility !== "fingerprint" ||
    claim.delivery.publicKey !== assignment.publicKey ||
    !delivery ||
    claim.delivery.expectedVersion !== delivery.version - 1
  )
    throw mismatch();

  const file = await readBuyerFile(
    context,
    workspace.id,
    jobId,
    claim.delivery.requestId,
  );
  const bytes = Buffer.from(file.contentBase64, "base64");
  if (
    file.filename !== claim.delivery.filename ||
    file.sha256 !== claim.delivery.sha256 ||
    delivery.body.size !== bytes.length
  )
    throw mismatch();

  const journal = await queryOne<
    Pick<
      JournalRow,
      | "organization_id"
      | "owner_address"
      | "input"
      | "template_name"
      | "template_dispatched"
      | "template_id"
      | "action_id"
      | "nonce"
      | "receipt"
    > & {
      salt: Buffer | null;
    }
  >(
    context.database,
    `select j.organization_id,j.owner_address,j.input,j.template_name,j.template_dispatched,
            j.template_id,j.action_id,j.nonce,j.receipt,s.salt
       from public.dual_agent_pilot_jobs j
       left join public.signudoc_private_workflow_receipt_salts s
         on s.workspace_id=j.workspace_id and s.job_id=$2
      where j.workspace_id=$1 and j.run_id=$2::uuid::text
        and j.catalogue_job_id='workflow-review'`,
    [workspace.id, jobId],
  );
  const accepted = {
    network: "Dual Sandbox" as const,
    jobId,
    acceptance: claim.acceptance,
    delivery: {
      deliveryId: claim.delivery.requestId,
      sha256: claim.delivery.sha256,
    },
  };
  if (!journal?.receipt) await checkWorkflowAnswer(claim, bytes);

  if (!journal)
    return {
      ...accepted,
      status: "not_published",
      verified: false,
      receipt: null,
    };
  if (
    !issuer ||
    journal.organization_id !== workspace.organizationId ||
    journal.owner_address !== issuer ||
    !Buffer.isBuffer(journal.salt) ||
    journal.salt.length !== 32
  )
    throw mismatch();
  const salt = journal.salt.toString("hex");
  const intent = privateWorkflowNativeInput(claim, issuer, salt);
  if (
    canonicalJson(journal.input) !== canonicalJson(intent) ||
    journal.template_name !== templateName(intent)
  )
    throw mismatch();
  if (!journal.receipt)
    return {
      ...accepted,
      status: "publication_pending",
      verified: false,
      receipt: null,
    };

  const receipt = nativeReceiptSchema.safeParse(journal.receipt);
  if (
    !receipt.success ||
    !journal.template_dispatched ||
    receipt.data.templateId !== journal.template_id ||
    receipt.data.actionId !== journal.action_id ||
    receipt.data.nonce !== journal.nonce
  )
    throw mismatch();

  try {
    await verifyWorkflowProof(
      privateWorkflowProof(issuer, claim, salt, receipt.data),
      bytes,
      issuer,
      createPublicReader(context),
    );
  } catch (error) {
    if (error instanceof TenantError && error.code === "dual_uncertain")
      return {
        ...accepted,
        status: "readback_pending",
        verified: false,
        receipt: null,
      };
    throw error;
  }
  return {
    ...accepted,
    status: "verified",
    verified: true,
    receipt: { ...receipt.data, fingerprint: intent.fingerprint },
  };
}
