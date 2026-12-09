import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { queryOne, withTransaction } from "../db/connection.ts";
import { withPilotLock } from "../agent-pilot-dual/journal.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { conflict, lockActiveOwner, readOutcome } from "./records.ts";
import { routeBinding, denied } from "./desks.ts";
import { hostedOutcomeReceiver, outcomeDeskRecordUrl } from "./installation.ts";
import {
  deskActions,
  type DraftDelivery,
  type DeskConfirmation,
} from "./contracts.ts";
import {
  currentApproval,
  digest,
  parseDelivery,
  receiveOutcome,
  transportSignature,
  type DeliveryEnvelope,
} from "./receiver.ts";
import {
  proveOutcomeOwner,
  publishOutcomeApproval,
  type OutcomeApproval,
  type OutcomePublicationProgress,
} from "./dual.ts";

type ApprovalRow = {
  id: string;
  permission_id: string;
  approval: OutcomeApproval;
  deliverable: DraftDelivery;
  progress: Partial<OutcomePublicationProgress>;
  confirmation: DeskConfirmation | null;
};
export type ApproveCommand = {
  caseId: string;
  version: number;
  revision: string;
  permissionId: string;
};
const confirmationSchema = z.object({
  id: z.uuid(),
  number: z.string().regex(/^(BOOK|PUR|PUB|MNT|REQ)-\d{5,}$/),
  recordUrl: z.string(),
  action: z.enum(deskActions),
});
export async function deliverOutcome(
  context: TenantContext,
  envelope: DeliveryEnvelope,
): Promise<DeskConfirmation> {
  const receiverOrigin = hostedOutcomeReceiver();
  if (!receiverOrigin) return receiveOutcome(context, parseDelivery(envelope));

  const result = await fetch(receiverOrigin + "/api/outcome-receiver", {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(35_000),
    headers: {
      "content-type": "application/json",
      "x-signudoc-delivery": transportSignature(context.key.key, envelope),
    },
    body: JSON.stringify(envelope),
  });
  if (!result.ok)
    throw new TenantError(
      "not_ready",
      result.status === 403
        ? "The receiving desk refused this handoff. Check its permission."
        : "The receiving desk has not confirmed this handoff. Check the same approval again.",
      result.status === 403 ? 403 : 503,
    );
  const body = await result.json();
  const parsed = confirmationSchema.safeParse(body.confirmation);
  if (
    !parsed.success ||
    body.approvalId !== envelope.approval.approvalId ||
    body.deliverableSha256 !== envelope.approval.deliverableSha256 ||
    parsed.data.action !== envelope.deliverable.action ||
    parsed.data.recordUrl !== outcomeDeskRecordUrl(parsed.data.id)
  )
    throw conflict("The receiver confirmation did not match this handoff.");
  return parsed.data;
}
export async function approveOutcome(
  context: TenantContext,
  presence: SenderPresence,
  cmd: ApproveCommand,
  ops = {
    prove: proveOutcomeOwner,
    publish: publishOutcomeApproval,
    deliver: deliverOutcome,
  },
) {
  const owner = presence.workspace;
  const issuer = await ops.prove(context, presence);
  const stored = await withTransaction(async (tx) => {
    await lockActiveOwner(tx, owner);
    const record = await readOutcome(tx, owner, cmd.caseId, cmd.version);
    if (record.analysis.revision !== cmd.revision)
      throw conflict(
        "The reviewed source version changed. Reopen its evidence.",
      );
    const prior = await queryOne<ApprovalRow>(
      tx,
      "select * from agent_outcome_approvals where case_id=$1 and version=$2",
      [cmd.caseId, cmd.version],
    );
    if (prior) {
      if (prior.permission_id !== cmd.permissionId)
        throw conflict("This version already has a named receiving desk.");
      return prior;
    }
    if (record.versions[0] !== cmd.version)
      throw conflict("Approve the latest saved version.");
    const route = await routeBinding(tx, cmd.permissionId, true);
    if (
      route.issuerId !== owner.id ||
      route.action !== record.input.actionType ||
      canonicalJson(route.issuer) !== canonicalJson(issuer)
    )
      throw denied();
    const chosen = record.analysis.options.find(
      (o) => o.optionId === record.analysis.recommendation.optionId,
    );
    if (
      record.analysis.draft.status !== "ready_for_review" ||
      record.analysis.recommendation.status !== "recommended" ||
      !chosen
    )
      throw conflict("Resolve the open evidence checks before approval.");
    const deliverable: DraftDelivery = {
      goal: record.input.goal,
      action: route.action,
      selectedOption: chosen.name,
      draft: record.analysis.draft.text,
      evidenceRevision: record.analysis.revision,
    };
    const id = randomUUID(),
      approvedAt = context.now();
    const approval: OutcomeApproval = {
      approvalId: id,
      revision: record.version,
      deliverableSha256: digest(deliverable),
      action: route.action,
      issuer,
      destination: route.destination,
      approvedAt,
      expiresAt: approvedAt + 24 * 60 * 60 * 1000,
      salt: randomBytes(32).toString("hex"),
    };
    return (await queryOne<ApprovalRow>(
      tx,
      `insert into agent_outcome_approvals(id,case_id,version,permission_id,approval,deliverable)
      values($1,$2,$3,$4,$5,$6) returning *`,
      [
        id,
        cmd.caseId,
        cmd.version,
        cmd.permissionId,
        JSON.stringify(approval),
        JSON.stringify(deliverable),
      ],
    ))!;
  }, context.database);
  if (stored.confirmation) return stored.confirmation;
  const receipt = await withPilotLock(context, issuer.address, async (db) => {
    const current = (await queryOne<ApprovalRow>(
      db,
      "select * from agent_outcome_approvals where id=$1",
      [stored.id],
    ))!;
    if (current.progress.receipt) return current.progress.receipt;
    const template = await queryOne<{
      template_claimed: boolean;
      template_id: string | null;
    }>(
      db,
      "select template_claimed,template_id from agent_outcome_issuers where workspace_id=$1",
      [owner.id],
    );
    if (!template) throw denied();
    const progress: OutcomePublicationProgress = {
      nonce: null,
      actionId: null,
      receipt: null,
      ...current.progress,
      templateClaimed: template.template_claimed,
      templateId: template.template_id,
    };
    const authorize = async () => {
      await currentApproval(db, stored.id, stored.permission_id);
      await routeBinding(db, stored.permission_id);
    };
    await authorize();
    return ops.publish(
      context,
      presence,
      stored.approval,
      progress,
      async (next) => {
        // One committed statement checkpoints both the reusable template and the action before dispatch.
        const { templateClaimed, templateId, ...action } = next;
        await db.query(
          `with issuer as(update agent_outcome_issuers set template_claimed=$2,template_id=$3 where workspace_id=$1 returning workspace_id)
        update agent_outcome_approvals set progress=$5 where id=$4 and exists(select 1 from issuer)`,
          [
            owner.id,
            templateClaimed,
            templateId,
            stored.id,
            JSON.stringify(action),
          ],
        );
      },
      authorize,
    );
  });
  let confirmation: DeskConfirmation;
  try {
    confirmation = await ops.deliver(context, {
      permissionId: stored.permission_id,
      approval: stored.approval,
      deliverable: stored.deliverable,
      receipt,
    });
  } catch (error) {
    if (error instanceof TenantError) throw error;
    throw new TenantError(
      "not_ready",
      "The receiving desk has not confirmed the request. Retry this same handoff.",
      503,
    );
  }
  await context.database.query(
    "update agent_outcome_approvals set confirmation=$2 where id=$1 and confirmation is null",
    [stored.id, JSON.stringify(confirmation)],
  );
  return confirmation;
}
