import {
  exportWorkspaceEnvelopeAuditCsv,
  type AuditCsvExport,
} from "../audit-export.ts";
import type { ViewerPresence } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import { requireTenantEnvelope } from "./draft.ts";
import { TenantError, tenantRecordOf } from "./protocol.ts";
import { recheckStage } from "./record.ts";
import { latestWrite, readOwnTenantAgreement, readTenantWrites } from "./store.ts";
import { readVerifiedWithdrawal } from "./withdrawal.ts";

export async function exportVerifiedWorkspaceAudit(
  context: TenantContext,
  presence: ViewerPresence,
  envelopeId: string,
): Promise<AuditCsvExport> {
  if (presence.role !== "owner") {
    throw new TenantError("forbidden", "Only the workspace owner can export this audit trail.", 403);
  }

  const workspaceId = presence.workspace.id;
  const envelope = await requireTenantEnvelope(context.database, workspaceId, envelopeId);
  const agreement = await readOwnTenantAgreement(context.database, workspaceId, envelopeId);
  if (!agreement?.objectId) {
    return exportWorkspaceEnvelopeAuditCsv(
      workspaceId,
      envelopeId,
      [["Dual record", "Awaiting issuance"]],
      context.database,
    );
  }

  const writes = await readTenantWrites(context.database, envelopeId);
  const stage = tenantRecordOf(agreement).stages.findLast(
    (step) => latestWrite(writes, step)?.settled === "confirmed",
  );
  const stageAction = stage ? latestWrite(writes, stage)?.resultId : null;
  if (!stage || !stageAction) {
    throw new TenantError("not_ready", "The current Dual record could not be verified for export.", 409);
  }

  const evidence: unknown[][] = [
    ["Dual organization", agreement.organizationId],
    ["Dual agreement", agreement.businessRef, agreement.objectId],
    ["Dual verified stage", stage, stageAction],
    ["Original PDF SHA-256", agreement.sourceSha256],
    ["Manifest SHA-256", agreement.manifestSha256],
  ];
  if (envelope.status === "voided") {
    const withdrawal = await readVerifiedWithdrawal(context, agreement).catch(() => null);
    if (!withdrawal) {
      throw new TenantError("not_ready", "The Dual withdrawal could not be verified for export.", 409);
    }
    evidence.push(["Dual withdrawal", withdrawal.objectId, withdrawal.actionId]);
  } else if (!(await recheckStage(context, agreement, stage)).ok) {
    throw new TenantError("not_ready", "The current Dual record could not be verified for export.", 409);
  }

  return exportWorkspaceEnvelopeAuditCsv(workspaceId, envelopeId, evidence, context.database);
}
