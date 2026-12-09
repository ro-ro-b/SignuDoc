import { createHash } from "node:crypto";

import {
  queryMany,
  queryOne,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "../db/connection.ts";
import { lockContractRegister } from "../dual-contracts/lock.ts";
import { readWorkspaceMode } from "../dual-workspace/config.ts";
import {
  lockWorkspaceNativeRetention,
  nativeRetentionDue,
  readNativeRetentionGate,
  readNativeRetentionReceipt,
  type RetentionBinding,
} from "../dual-workspace/retention-native.ts";
import {
  isRetentionPeriod,
  RETENTION_PERIODS,
} from "../dual-workspace/retention.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import { archivedQuoteIdentity, readCommittedQuoteSource } from "../job-handoff/source.ts";
import { listEnvelopeStorageKeys } from "../retention.ts";
import { buildEnvelopePrefix } from "../services/storage-keys.ts";
import type { StorageService } from "../services/storage.ts";
import { tenantContextFrom, type TenantContext } from "./context.ts";
import { COMPLETION_MAIL_RETENTION_GRACE_MS } from "./completion-mail.ts";
import { isPublishedRegistration } from "./publish.ts";
import { proveRetentionAgreement } from "./retention-proof.ts";

// Native policy and the agreement's original Dual proof are both read before
// the private rows can expire. Keep the receipt and published registration in the
// same transaction as the deletion. The durable queue removes owned files afterwards.
const DAY_MS = 24 * 60 * 60 * 1000;
const AGREEMENTS_PER_RUN = 8;
const FILES_PER_RUN = 2000;

export type WorkspaceRetentionSummary = {
  agreementsDeleted: number;
  /** Agreements that were due but could not be deleted; tried again next run. */
  deletionFailures: string[];
  /** Queued files that could not be removed; tried again next run. */
  fileRemovalFailures: number;
  filesRemoved: number;
  recordsArchived: number;
};

export function workspaceRetentionFailed(
  summary: WorkspaceRetentionSummary,
): boolean {
  return summary.deletionFailures.length > 0 || summary.fileRemovalFailures > 0;
}

const sha256Hex = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

async function retentionTablesExist(database: DbExecutor): Promise<boolean> {
  const result = await queryOne<{ present: boolean }>(
    database,
    `SELECT to_regclass('public.dual_workspace_storage_cleanup') IS NOT NULL
          AND to_regclass('public.dual_retention_native') IS NOT NULL
          AND to_regclass('public.dual_bulk_rows') IS NOT NULL
          AND to_regclass('public.dual_contract_items') IS NOT NULL AS present`,
  );

  return result?.present === true;
}

type Candidate = { envelopeId: string; workspaceId: string };

/**
 * Finished agreements that look due now, oldest first. Only a first pass:
 * each is checked again, held, before anything is deleted.
 */
async function listDueAgreements(
  database: DbExecutor,
  now: number,
): Promise<Candidate[]> {
  return queryMany<Candidate>(
    database,
    `
      SELECT e.id AS "envelopeId", e.workspace_id AS "workspaceId"
      FROM envelopes e
      JOIN dual_retention_native p ON p.workspace_id = e.workspace_id
      JOIN dual_tenant_agreements a
        ON a.envelope_id = e.id AND a.workspace_id = e.workspace_id
      WHERE e.status = 'completed'
        AND NOT e.part11
        AND e.completed_at IS NOT NULL
        AND p.pending_revision IS NULL
        AND (p.current_receipt #>> '{policy,keep_forever}') = 'false'
        AND (p.current_receipt #>> '{policy,duration_days}')::int = ANY($2::int[])
        AND (p.current_receipt #>> '{policy,effective_at}')::bigint <= $1::bigint
        AND e.completed_at * 1000
            + (p.current_receipt #>> '{policy,duration_days}')::bigint
              * ${String(DAY_MS)} <= $1::bigint
        AND a.authority_sealed IS NULL
        AND (a.authority_key_id IS NULL OR a.authority_revoked_at IS NOT NULL)
        AND a.completion_released_at IS NOT NULL
        AND a.registration IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM dual_tenant_completion_mail m
          WHERE m.envelope_id = e.id AND m.state IN ('leased','accepted')
            AND COALESCE(m.accepted_at, m.leased_at) > $1::bigint - ${String(COMPLETION_MAIL_RETENTION_GRACE_MS)}
        )
        AND NOT EXISTS (
          SELECT 1 FROM dual_bulk_rows r
          WHERE r.envelope_id = e.id AND r.state <> 'dispatched'
        )
        AND NOT EXISTS (
          SELECT 1 FROM dual_tenant_writes w
          WHERE w.envelope_id = e.id
            AND w.settled IS NULL AND w.dispatch <> 'rejected'
        )
        AND NOT EXISTS (
          SELECT 1 FROM dual_tenant_invitations i
          WHERE i.envelope_id = e.id AND i.state = 'leased'
        )
        AND NOT EXISTS (
          SELECT 1 FROM dual_contract_items i
          WHERE i.envelope_id = e.id AND i.pending_revision IS NOT NULL
        )
      ORDER BY COALESCE(e.completed_at, e.declined_at, e.voided_at, e.updated_at) ASC,
               e.id ASC
      LIMIT $3
    `,
    [now, [...RETENTION_PERIODS], AGREEMENTS_PER_RUN],
  );
}

type HeldEnvelope = {
  evidenceKey: string | null;
  finishedAt: number | string;
  id: string;
  part11: boolean;
  signedPdfKey: string | null;
  sourcePdfKey: string;
  sourcePdfHash: string;
  sourcePdfSizeBytes: number;
  title: string;
  status: "completed" | "declined" | "draft" | "sent" | "voided";
};

type HeldAgreement = {
  sourceSha256: string;
  authorityKeyId: string | null;
  authorityLive: boolean;
  authorityRevokedAt: number | string | null;
  businessRef: string;
  completionReleasedAt: number | string | null;
  organizationId: string;
  ownerAddress: string;
  objectId: string | null;
  templateId: string | null;
  registration: string | null;
};

/**
 * Deletes a due agreement under the workspace policy and agreement locks.
 * False leaves the agreement intact when it is ineligible.
 */
async function retireAgreement(
  tx: DbExecutor,
  candidate: Candidate,
  context: TenantContext,
  storage: StorageService,
): Promise<boolean> {
  const { envelopeId, workspaceId } = candidate;

  if (
    !(await lockWorkspaceNativeRetention(tx, workspaceId)) ||
    !(await lockContractRegister(tx, envelopeId))
  ) {
    return false;
  }

  // Keep the journal until any dispatched contract revision is settled.
  if (
    await queryOne(
      tx,
      `SELECT 1 FROM dual_contract_items
        WHERE envelope_id = $1 AND pending_revision IS NOT NULL LIMIT 1`,
      [envelopeId],
    )
  ) {
    return false;
  }
  const binding = await queryOne<RetentionBinding>(
    tx,
    `SELECT id AS "workspaceId", organization_id AS "organizationId",
            wallet_address AS "ownerAddress" FROM dual_workspaces
      WHERE id = $1 AND status = 'active' FOR SHARE`,
    [workspaceId],
  );
  const expected = await readNativeRetentionReceipt(tx, workspaceId);
  if (
    !binding ||
    !expected ||
    !isRetentionPeriod(expected.policy.duration_days)
  ) {
    return false;
  }

  const envelope = await queryOne<HeldEnvelope>(
    tx,
    `
      SELECT
        id,
        status,
        part11,
        source_pdf_key AS "sourcePdfKey",
        source_pdf_hash AS "sourcePdfHash",
        source_pdf_size_bytes AS "sourcePdfSizeBytes",
        title,
        signed_pdf_key AS "signedPdfKey",
        evidence_key AS "evidenceKey",
        completed_at AS "finishedAt"
      FROM envelopes
      WHERE id = $1 AND workspace_id = $2
      FOR UPDATE
    `,
    [envelopeId, workspaceId],
  );

  if (
    !envelope ||
    envelope.part11 ||
    envelope.status !== "completed" ||
    !envelope.signedPdfKey ||
    !envelope.finishedAt
  ) {
    return false;
  }

  const completedAt = Number(envelope.finishedAt) * 1000;
  const checkedAt = context.now();
  if (
    expected.policy.keep_forever ||
    expected.policy.effective_at > checkedAt ||
    completedAt + expected.policy.duration_days * DAY_MS > checkedAt
  ) {
    return false;
  }

  const agreement = await queryOne<HeldAgreement>(
    tx,
    `
      SELECT
        business_ref AS "businessRef",
        source_sha256 AS "sourceSha256",
        registration,
        organization_id AS "organizationId",
        owner_address AS "ownerAddress",
        object_id AS "objectId",
        template_id AS "templateId",
        completion_released_at AS "completionReleasedAt",
        authority_sealed IS NOT NULL AS "authorityLive",
        authority_key_id AS "authorityKeyId",
        authority_revoked_at AS "authorityRevokedAt"
      FROM dual_tenant_agreements
      WHERE envelope_id = $1 AND workspace_id = $2
      FOR UPDATE
    `,
    [envelopeId, workspaceId],
  );

  if (
    !agreement ||
    agreement.authorityLive ||
    (agreement.authorityKeyId !== null &&
      agreement.authorityRevokedAt === null) ||
    agreement.organizationId !== binding.organizationId ||
    agreement.ownerAddress !== binding.ownerAddress ||
    !agreement.objectId ||
    !agreement.templateId ||
    agreement.completionReleasedAt === null ||
    !agreement.registration ||
    !isPublishedRegistration(agreement.registration, agreement.businessRef)
  ) {
    return false;
  }

  // Held, so that no write can be claimed and no invitation leased until
  // this commits. A new write cannot be opened either: it needs a share of
  // the agreement's row, held above.
  const writes = await queryMany<{ dispatch: string; settled: string | null }>(
    tx,
    `SELECT dispatch, settled FROM dual_tenant_writes WHERE envelope_id = $1 FOR UPDATE`,
    [envelopeId],
  );
  const invitations = await queryMany<{ state: string }>(
    tx,
    `SELECT state FROM dual_tenant_invitations WHERE envelope_id = $1 FOR UPDATE`,
    [envelopeId],
  );

  if (
    writes.some(
      (write) => write.settled === null && write.dispatch !== "rejected",
    ) ||
    invitations.some((invitation) => invitation.state === "leased")
  ) {
    return false;
  }

  // Take every row, including pending recipients. A worker that loses this
  // race cannot claim a deleted row. An ACK lost weeks ago cannot extend the
  // owner's signed retention policy indefinitely.
  const mail = await tx.query<{ state: string; observedAt: number | null }>(
    `SELECT state, COALESCE(accepted_at, leased_at) AS "observedAt"
     FROM dual_tenant_completion_mail WHERE envelope_id = $1 FOR UPDATE`, [envelopeId],
  );
  if (mail.rows.some(row => (row.state === "leased" || row.state === "accepted") &&
    Number(row.observedAt) > checkedAt - COMPLETION_MAIL_RETENTION_GRACE_MS)) return false;

  // The agreement's own files, and nothing outside its own folder.
  const ownerRef = workspaceOwnerRef(workspaceId);
  const folder = `${buildEnvelopePrefix({ envelopeId, userId: ownerRef })}/`;
  const listed =
    (
      await listEnvelopeStorageKeys([{ ...envelope, userId: ownerRef }], tx)
    ).get(envelopeId) ?? [];
  const foreign = listed.filter((key) => !key.startsWith(folder));

  if (foreign.length > 0) {
    throw new Error(
      `Agreement ${envelopeId} names stored files outside its own folder, so nothing of it was deleted. Investigate before it is tried again.`,
    );
  }

  if (
    !(await proveRetentionAgreement(context, storage, {
      ...agreement,
      envelopeId,
      workspaceId,
      objectId: agreement.objectId,
      templateId: agreement.templateId,
      registration: agreement.registration,
      signedPdfKey: envelope.signedPdfKey,
    }))
  ) {
    throw new Error(
      "The sealed PDF and its Dual record could not be verified for retention.",
    );
  }

  const source = agreement.sourceSha256 === envelope.sourcePdfHash
    ? await readCommittedQuoteSource(storage, workspaceId, envelope, null)
    : null;
  const quoteIdentity = archivedQuoteIdentity(envelope.title, source);

  const gate = await readNativeRetentionGate(
    { ...context, database: tx },
    binding,
    expected,
  );
  const now = context.now();
  if (!gate.allowRemoval) {
    throw new Error(
      `Dual did not confirm the current retention policy (${gate.reason}).`,
    );
  }
  if (!nativeRetentionDue(gate, completedAt, now)) {
    return false;
  }

  await tx.query(
    `
      INSERT INTO dual_tenant_archived_records (
        business_ref, envelope_id, workspace_id, organization_id,
        template_id, object_id, registration, registration_sha256,
        completion_released_at, archived_at, retention_policy_object_id,
        retention_policy_action_id, retention_policy_revision, retention_policy_checked_at,
        job_quote_identity_recorded, job_quote_reference_sha256
      )
      SELECT business_ref, envelope_id, workspace_id, organization_id,
             template_id, object_id, registration, $3::text,
             completion_released_at, $4::bigint, $5::text, $6::text, $7::int, $8::bigint,
             $9::boolean, workspace_job_quote_reference_hash($2, $10)
      FROM dual_tenant_agreements
      WHERE envelope_id = $1 AND workspace_id = $2
      ON CONFLICT (business_ref) DO NOTHING
    `,
    [
      envelopeId,
      workspaceId,
      sha256Hex(agreement.registration),
      now,
      gate.receipt.objectId,
      gate.receipt.actionId,
      gate.receipt.policy.revision,
      gate.checkedAt,
      quoteIdentity.recorded,
      quoteIdentity.quoteReference,
    ],
  );

  const kept = await queryOne<{
    envelopeId: string;
    registration: string;
    registrationSha256: string;
    policyActionId: string;
  }>(
    tx,
    `SELECT envelope_id AS "envelopeId", registration,
            registration_sha256 AS "registrationSha256",
            retention_policy_action_id AS "policyActionId"
       FROM dual_tenant_archived_records WHERE business_ref = $1`,
    [agreement.businessRef],
  );

  if (
    kept?.envelopeId !== envelopeId ||
    kept.registration !== agreement.registration ||
    kept.registrationSha256 !== sha256Hex(kept.registration) ||
    kept.policyActionId !== gate.receipt.actionId
  ) {
    throw new Error(
      "The exact public record and native policy receipt could not be archived.",
    );
  }

  await tx.query(
    `
      INSERT INTO dual_workspace_storage_cleanup (
        storage_key, workspace_id, envelope_id, attempts, created_at, updated_at
      )
      SELECT queued.storage_key, $2::text, $3::text, 0, $4::bigint, $4::bigint
      FROM unnest($1::text[]) AS queued(storage_key)
      ON CONFLICT (storage_key) DO NOTHING
    `,
    [listed, workspaceId, envelopeId, now],
  );

  // A completed bulk row keeps its native dispatch receipt and business
  // reference. Retire only its link to the private envelope.
  await tx.query(
    "UPDATE dual_bulk_rows SET envelope_id = NULL WHERE envelope_id = $1 AND state = 'dispatched'",
    [envelopeId],
  );

  // Its guests, fields, audit trail, evidence, manifest, journal and
  // invitations go with it (each cascades from the envelope).
  const deleted = await tx.query(
    `DELETE FROM envelopes WHERE id = $1 AND workspace_id = $2 AND status = $3`,
    [envelopeId, workspaceId, envelope.status],
  );

  if (deleted.rowCount !== 1) {
    throw new Error(`Agreement ${envelopeId} could not be deleted.`);
  }

  return true;
}

/**
 * Removes queued files, oldest first. A file that is already gone counts as
 * removed. One that cannot be removed stays queued, with the problem and its
 * attempts, and moves to the back for the next run.
 */
async function removeQueuedFiles(
  database: DbExecutor,
  storageService: StorageService,
  now: number,
  summary: WorkspaceRetentionSummary,
) {
  const queued = await queryMany<{ envelopeId: string; storageKey: string }>(
    database,
    `
      SELECT storage_key AS "storageKey", envelope_id AS "envelopeId"
      FROM dual_workspace_storage_cleanup
      ORDER BY updated_at ASC, storage_key ASC
      LIMIT $1
    `,
    [FILES_PER_RUN],
  );

  for (const file of queued) {
    try {
      await storageService.deleteObject(file.storageKey);
    } catch (error) {
      summary.fileRemovalFailures += 1;
      console.error(
        `Failed to remove a stored file of deleted workspace agreement ${file.envelopeId}; it is tried again on the next run:`,
        error,
      );
      await database.query(
        `
          UPDATE dual_workspace_storage_cleanup
          SET attempts = attempts + 1, last_problem = $2, updated_at = $3
          WHERE storage_key = $1
        `,
        [
          file.storageKey,
          (error instanceof Error ? error.message : String(error)).slice(
            0,
            1000,
          ),
          now,
        ],
      );
      continue;
    }

    await database.query(
      `DELETE FROM dual_workspace_storage_cleanup WHERE storage_key = $1`,
      [file.storageKey],
    );
    summary.filesRemoved += 1;
  }
}

/** Applies every workspace's period once. `now` in milliseconds. */
export async function applyWorkspaceRetention({
  database,
  now,
  storageService,
  context,
}: {
  database: DbPool;
  now?: number;
  storageService: StorageService;
  context?: TenantContext;
}): Promise<WorkspaceRetentionSummary> {
  const summary: WorkspaceRetentionSummary = {
    agreementsDeleted: 0,
    deletionFailures: [],
    fileRemovalFailures: 0,
    filesRemoved: 0,
    recordsArchived: 0,
  };

  // A database the migration has not reached keeps everything.
  if (!(await retentionTablesExist(database))) {
    return summary;
  }

  const mode = readWorkspaceMode();
  const tenant =
    context ??
    (mode.state === "on"
      ? tenantContextFrom(mode.config, {
          database,
          ...(now !== undefined ? { now: () => now } : {}),
        })
      : null);
  const checkedAt = now ?? tenant?.now() ?? Date.now();
  const due = tenant ? await listDueAgreements(database, checkedAt) : [];
  for (const candidate of due) {
    try {
      const retired = await withTransaction(
        (tx) => retireAgreement(tx, candidate, tenant!, storageService),
        database,
      );

      if (retired) {
        summary.agreementsDeleted += 1;
        summary.recordsArchived += 1;
      }
    } catch (error) {
      summary.deletionFailures.push(candidate.envelopeId);
      console.error(
        `Workspace retention could not delete agreement ${candidate.envelopeId}; nothing of it was deleted:`,
        error,
      );
    }
  }

  // Files of this run's deletions, and of earlier runs' that failed.
  await removeQueuedFiles(database, storageService, checkedAt, summary);

  return summary;
}
