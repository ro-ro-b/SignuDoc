import type { DbExecutor } from "../db/connection.ts";
import { readTenantWrites, type TenantAgreement } from "./store.ts";

/** Freeze the exact agreement, never just a browser-supplied business reference. */
export function agreementOperationIntent(agreement: TenantAgreement, details: unknown) {
  return {
    envelopeId: agreement.envelopeId,
    objectId: agreement.objectId,
    manifestSha256: agreement.manifestSha256,
    sourceSha256: agreement.sourceSha256,
    details,
  };
}

export async function withdrawalFeeIntent(
  database: DbExecutor,
  agreement: TenantAgreement,
  correction?: { position: number; email: string },
) {
  const row = (await database.query<{ correction_position: number | null; corrected_email: string | null }>(
    "SELECT correction_position,corrected_email FROM dual_tenant_withdrawals WHERE envelope_id=$1 AND workspace_id=$2",
    [agreement.envelopeId, agreement.workspaceId],
  )).rows[0];
  const writes = await readTenantWrites(database, agreement.envelopeId);
  const confirmed = writes.filter((write) => write.settled === "confirmed" && write.step !== "template");
  return agreementOperationIntent(agreement, {
    correction: correction ?? (row?.correction_position ? { position: row.correction_position, email: row.corrected_email } : null),
    stages: confirmed.map((write) => ({ stage: write.step, actionId: write.resultId, dataHash: write.dataHash })),
    maximumActions: 1,
  });
}
