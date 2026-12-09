import type { DbExecutor } from "../db/connection.ts";
import {
  tenantProgressApprovalView,
  type ApprovalViewer,
} from "../dual-tenant/approval.ts";
import { requireTenantEnvelope } from "../dual-tenant/draft.ts";
import { readAgreementKickoffView } from "../dual-tenant/kickoff-store.ts";
import { readTenantWrites } from "../dual-tenant/store.ts";
import {
  agreementProgressOf,
  confirmedAgreementStages,
  type AgreementJournal,
  type AgreementLifecycle,
  type ProgressGuest,
} from "./agreements.ts";
import type { ProgressRecord, ProgressResult } from "./types.ts";

type Relation =
  | "agreements"
  | "approvals"
  | "invitations"
  | "withdrawals"
  | "closures"
  | "bulk";

/** Exact workspace agreement and saved evidence, in the caller's read snapshot. */
export async function readAgreementProgress(
  db: DbExecutor,
  workspaceId: string,
  envelopeId: string,
  network: ProgressResult["network"],
  viewer: ApprovalViewer,
  now: number,
): Promise<ProgressRecord> {
  const envelope = await requireTenantEnvelope(db, workspaceId, envelopeId);
  const {
    rows: [relations],
  } = await db.query<Record<Relation, boolean>>(
    `SELECT
       to_regclass('public.dual_tenant_writes') IS NOT NULL AS agreements,
       to_regclass('public.dual_tenant_approvals') IS NOT NULL AS approvals,
       to_regclass('public.dual_tenant_invitations') IS NOT NULL AS invitations,
       to_regclass('public.dual_tenant_withdrawals') IS NOT NULL AS withdrawals,
       to_regclass('public.dual_tenant_closure_actions') IS NOT NULL AS closures,
       to_regclass('public.dual_bulk_rows') IS NOT NULL AS bulk`,
  );
  const scope = [workspaceId, envelopeId];
  const agreement = relations.agreements
    ? ((
        await db.query<AgreementJournal>(
          `SELECT a.business_ref AS "businessRef",
                a.organization_id AS "organizationId", a.object_id AS "objectId",
                a.manifest, a.manifest_sha256 AS "manifestSha256",
                a.source_sha256 AS "sourceSha256", a.policy,
                a.signer_count::int AS "signerCount",
                e.tenant_record_version::int AS "recordVersion",
                COALESCE(to_jsonb(e)->>'tenant_routing', 'ordered') AS "draftRouting",
                a.completion_released_at IS NOT NULL AND a.registration IS NOT NULL AS released,
                a.release_problem AS "releaseProblem"
         FROM dual_tenant_agreements a JOIN envelopes e ON e.id = a.envelope_id
         WHERE a.workspace_id = $1 AND e.workspace_id = $1 AND e.id = $2`,
          scope,
        )
      ).rows[0] ?? null)
    : null;
  const writes = agreement ? await readTenantWrites(db, envelopeId) : [];
  const { rows: guests } = await db.query<ProgressGuest>(
    `SELECT s.status, s.signed_at AS "signedAt",
            ${relations.invitations ? 'i.state AS invitation, i.leased_at AS "leasedAt"' : 'NULL AS invitation, NULL AS "leasedAt"'}
     FROM signers s JOIN envelopes e ON e.id = s.envelope_id
     ${relations.invitations ? "LEFT JOIN dual_tenant_invitations i ON i.envelope_id = e.id AND i.signer_id = s.id" : ""}
     WHERE e.workspace_id = $1 AND e.id = $2 AND s.role = 'signer'
     ORDER BY s.sign_order, s.id`,
    scope,
  );
  const {
    rows: [lifecycle],
  } = await db.query<AgreementLifecycle>(
    `SELECT ${
      relations.withdrawals
        ? `
              w.state AS "withdrawalState", w.correction_position IS NOT NULL AS "correctionPending",
              w.receipt->>'objectId' AS "withdrawalObjectId", w.receipt->>'actionId' AS "withdrawalActionId",
              w.receipt #>> '{snapshot,agreement_object_id}' AS "withdrawalAgreementId",
              w.receipt #>> '{snapshot,withdrawal}' AS "withdrawalDecision"`
        : `NULL AS "withdrawalState", false AS "correctionPending",
                NULL AS "withdrawalObjectId", NULL AS "withdrawalActionId",
                NULL AS "withdrawalAgreementId", NULL AS "withdrawalDecision"`
    },
            ${
              relations.closures
                ? `
              p.id IS NOT NULL AS "closurePolicy", p.intent->>'kind' AS "closureKind",
              p.confirmed_at IS NOT NULL AS "closureConfirmed", c.nonce IS NOT NULL AS "closureChecking",
              c.receipt->>'objectId' AS "closureObjectId", c.receipt->>'actionId' AS "closureActionId",
              c.snapshot->>'agreement_object_id' AS "closureAgreementId", c.snapshot->>'decision' AS "closureDecision"`
                : `false AS "closurePolicy", NULL AS "closureKind", false AS "closureConfirmed",
                false AS "closureChecking", NULL AS "closureObjectId", NULL AS "closureActionId",
                NULL AS "closureAgreementId", NULL AS "closureDecision"`
            },
            ${relations.bulk ? 'b.state AS "batchState"' : 'NULL AS "batchState"'}
     FROM envelopes e
     ${relations.withdrawals ? "LEFT JOIN dual_tenant_withdrawals w ON w.envelope_id = e.id AND w.workspace_id = e.workspace_id" : ""}
     ${
       relations.closures
         ? `LEFT JOIN dual_tenant_closure_policies p ON p.envelope_id = e.id
       LEFT JOIN dual_tenant_closure_actions c ON c.grant_id = p.id AND c.kind = 'revoke'`
         : ""
     }
     ${
       relations.bulk
         ? `LEFT JOIN LATERAL (
       SELECT r.state FROM dual_bulk_rows r JOIN dual_bulk_batches b ON b.id = r.batch_id
       WHERE r.envelope_id = e.id AND b.workspace_id = e.workspace_id
         AND to_jsonb(b)->>'cancel_requested_at' IS NULL
       ORDER BY r.updated_at DESC, r.batch_id DESC LIMIT 1
     ) b ON e.status = 'draft'`
         : ""
     }
     WHERE e.workspace_id = $1 AND e.id = $2`,
    scope,
  );

  const approval =
    relations.approvals && envelope.status === "draft"
      ? await tenantProgressApprovalView(
          db,
          envelopeId,
          agreement,
          agreement !== null &&
            confirmedAgreementStages(agreement, writes).has("issued"),
          viewer,
        )
      : null;

  return agreementProgressOf({
    envelope,
    agreement,
    writes,
    guests,
    lifecycle,
    approval,
    kickoff:
      envelope.status === "draft" && agreement
        ? await readAgreementKickoffView(db, envelopeId, envelope.status)
        : undefined,
    network,
    role: viewer.role,
    now,
  });
}

/** Only a completed, available seal can establish a link to a signed job. */
export function sealedAgreementRelationHash(
  record: ProgressRecord,
): string | undefined {
  const completed = record.steps.some(
    ({ id, state }) => id === "completed" && state === "complete",
  );
  return completed ? record.agreementHashes[0] : undefined;
}
