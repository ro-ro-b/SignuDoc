import { COMPLETION_MAIL_AUTOMATIC_LOOKUPS, COMPLETION_MAIL_CHECK_DELAY_MS } from "./completion-mail.ts";
import { queryOne, type DbExecutor } from "../db/connection.ts";
import {
  DUAL_REQUEST_ID_PATTERN,
  isPermanentRefusal,
  TENANT_REFUSAL_REASONS,
  TenantError,
  tenantPolicyOf,
  type StageSnapshot,
  type TenantPolicy,
  type TenantRefusal,
  type TenantRefusalReason,
  type TenantRouting,
  type TenantWriteStep,
} from "./protocol.ts";
import {
  isJournalStage,
  isPlainObject,
  orderedStageSnapshot,
} from "./snapshot.ts";
import type { TenantNativeMode } from "./private-fingerprint.ts";

// The durable state of tenant sending (db/migrations/…_dual_tenant_sending.sql).
// Every change that must happen once is one statement that says in its WHERE
// clause what it expects, and reports whether it won.

export type TenantAgreement = {
  authorityDestroyedAt: number | null;
  authorityExpiresAt: number | null;
  authorityKeyId: string | null;
  authorityName: string | null;
  authorityRevokedAt: number | null;
  authoritySealed: Buffer | null;
  businessRef: string;
  completionEmailsSentAt: number | null;
  completionReleasedAt: number | null;
  contactSealed: Buffer | null;
  createdAt: number;
  /**
   * How its draft's guests are invited (envelopes.tenant_routing), as
   * stored: tenantRecordOf refuses one that is not the routing its manifest
   * froze. "ordered" before that column exists.
   */
  draftRouting: string | null;
  envelopeId: string;
  firstEvidence: Buffer | null;
  manifest: Buffer;
  manifestSha256: string;
  nativeMode: TenantNativeMode;
  objectId: string | null;
  organizationId: string;
  ownerAddress: string;
  privateFingerprintSalt: Buffer | null;
  /** As stored; read through tenantPolicyOf, which refuses any it does not know. */
  policy: string;
  /**
   * The record version its draft is marked with (envelopes.
   * tenant_record_version), as stored: tenantPolicyOf refuses one that does
   * not match the policy.
   */
  recordVersion: number | null;
  registration: string | null;
  releaseProblem: string | null;
  sealKeyId: string;
  secondEvidence: Buffer | null;
  secondReleasedAt: number | null;
  sentAt: number | null;
  /** owner-update-v2: the number of guests, frozen when first recorded. Null otherwise. */
  signerCount: number | null;
  sourceSha256: string;
  templateId: string | null;
  templateName: string;
  templateSha256: string | null;
  updatedAt: number;
  walletId: string;
  workspaceId: string;
};

/**
 * An agreement's columns, with its draft's routing where the column exists
 * (tenantRoutingColumnsExist) and "ordered" where it does not yet.
 */
const agreementColumns = (routing: boolean) => `
  envelope_id AS "envelopeId",
  workspace_id AS "workspaceId",
  organization_id AS "organizationId",
  wallet_id AS "walletId",
  owner_address AS "ownerAddress",
  business_ref AS "businessRef",
  template_name AS "templateName",
  manifest,
  manifest_sha256 AS "manifestSha256",
  native_mode AS "nativeMode",
  private_fingerprint_salt AS "privateFingerprintSalt",
  source_sha256 AS "sourceSha256",
  template_id AS "templateId",
  template_sha256 AS "templateSha256",
  object_id AS "objectId",
  first_evidence AS "firstEvidence",
  second_evidence AS "secondEvidence",
  contact_sealed AS "contactSealed",
  seal_key_id AS "sealKeyId",
  authority_key_id AS "authorityKeyId",
  authority_name AS "authorityName",
  authority_sealed AS "authoritySealed",
  authority_expires_at AS "authorityExpiresAt",
  authority_destroyed_at AS "authorityDestroyedAt",
  authority_revoked_at AS "authorityRevokedAt",
  sent_at AS "sentAt",
  second_released_at AS "secondReleasedAt",
  completion_released_at AS "completionReleasedAt",
  completion_emails_sent_at AS "completionEmailsSentAt",
  registration,
  release_problem AS "releaseProblem",
  policy,
  signer_count AS "signerCount",
  (
    SELECT e.tenant_record_version FROM envelopes e
    WHERE e.id = dual_tenant_agreements.envelope_id
  ) AS "recordVersion",
  ${
    routing
      ? `(
    SELECT e.tenant_routing FROM envelopes e
    WHERE e.id = dual_tenant_agreements.envelope_id
  )`
      : "'ordered'::text"
  } AS "draftRouting",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

async function agreementColumnsFor(database: DbExecutor): Promise<string> {
  return agreementColumns(await tenantRoutingColumnsExist(database));
}

type AgreementRow = Omit<
  TenantAgreement,
  | "authorityDestroyedAt"
  | "authorityExpiresAt"
  | "authorityRevokedAt"
  | "completionEmailsSentAt"
  | "completionReleasedAt"
  | "createdAt"
  | "recordVersion"
  | "secondReleasedAt"
  | "sentAt"
  | "signerCount"
  | "updatedAt"
> &
  Record<
    | "authorityDestroyedAt"
    | "authorityExpiresAt"
    | "authorityRevokedAt"
    | "completionEmailsSentAt"
    | "completionReleasedAt"
    | "createdAt"
    | "recordVersion"
    | "secondReleasedAt"
    | "sentAt"
    | "signerCount"
    | "updatedAt",
    number | string | null
  >;

const num = (value: number | string | null): number | null =>
  value === null ? null : Number(value);

function mapAgreement(row: AgreementRow): TenantAgreement {
  return {
    ...row,
    authorityDestroyedAt: num(row.authorityDestroyedAt),
    authorityExpiresAt: num(row.authorityExpiresAt),
    authorityRevokedAt: num(row.authorityRevokedAt),
    completionEmailsSentAt: num(row.completionEmailsSentAt),
    completionReleasedAt: num(row.completionReleasedAt),
    createdAt: num(row.createdAt) ?? 0,
    recordVersion: num(row.recordVersion),
    secondReleasedAt: num(row.secondReleasedAt),
    sentAt: num(row.sentAt),
    signerCount: num(row.signerCount),
    updatedAt: num(row.updatedAt) ?? 0,
  };
}

let tablesSeen = false;
let tablesMissingUntil = 0;

/** For tests that create or drop the tables. */
export function forgetTenantTablesForTests() {
  tablesSeen = false;
  tablesMissingUntil = 0;
}

export async function tenantTablesExist(database: DbExecutor) {
  if (tablesSeen) {
    return true;
  }

  if (Date.now() < tablesMissingUntil) {
    return false;
  }

  const result = await database.query<{ present: boolean }>(
    `SELECT to_regclass('public.dual_tenant_writes') IS NOT NULL AS present`,
  );

  tablesSeen = result.rows[0]?.present === true;
  tablesMissingUntil = tablesSeen ? 0 : Date.now() + 5_000;

  return tablesSeen;
}

export async function requireTenantTables(database: DbExecutor) {
  if (!(await tenantTablesExist(database))) {
    throw new TenantError(
      "not_ready",
      "Sending from a workspace needs its database tables. Ask your administrator to run npm run db:migrate.",
      503,
    );
  }
}

/** The agreement of an envelope, whoever owns it. Workers only. */
export async function readTenantAgreement(
  database: DbExecutor,
  envelopeId: string,
): Promise<TenantAgreement | null> {
  const result = await database.query<AgreementRow>(
    `SELECT ${await agreementColumnsFor(database)} FROM dual_tenant_agreements WHERE envelope_id = $1`,
    [envelopeId],
  );

  return result.rows[0] ? mapAgreement(result.rows[0]) : null;
}

/** The agreement of an envelope, only for the workspace that owns it. */
export async function readOwnTenantAgreement(
  database: DbExecutor,
  workspaceId: string,
  envelopeId: string,
): Promise<TenantAgreement | null> {
  const result = await database.query<AgreementRow>(
    `SELECT ${await agreementColumnsFor(database)} FROM dual_tenant_agreements
     WHERE envelope_id = $1 AND workspace_id = $2`,
    [envelopeId, workspaceId],
  );

  return result.rows[0] ? mapAgreement(result.rows[0]) : null;
}

export async function readTenantAgreementByRef(
  database: DbExecutor,
  businessRef: string,
): Promise<TenantAgreement | null> {
  const result = await database.query<AgreementRow>(
    `SELECT ${await agreementColumnsFor(database)} FROM dual_tenant_agreements WHERE business_ref = $1`,
    [businessRef],
  );

  return result.rows[0] ? mapAgreement(result.rows[0]) : null;
}

export async function insertTenantAgreement(
  database: DbExecutor,
  input: {
    businessRef: string;
    contactSealed: Buffer | null;
    envelopeId: string;
    manifest: Buffer;
    manifestSha256: string;
    nativeMode: TenantNativeMode;
    now: number;
    organizationId: string;
    ownerAddress: string;
    privateFingerprintSalt: Buffer | null;
    /** Named on every row this app records; the column's default is "legacy". */
    policy: TenantPolicy;
    sealKeyId: string;
    /** owner-update-v2 only: its number of guests. Null for every other policy. */
    signerCount: number | null;
    sourceSha256: string;
    templateName: string;
    walletId: string;
    workspaceId: string;
  },
): Promise<boolean> {
  // Never a row whose policy and number of guests disagree.
  tenantPolicyOf({ policy: input.policy, signerCount: input.signerCount });

  const result = await database.query(
    `
      INSERT INTO dual_tenant_agreements (
        envelope_id, workspace_id, organization_id, wallet_id, owner_address,
        business_ref, template_name, manifest, manifest_sha256, source_sha256,
        contact_sealed, seal_key_id, policy, created_at, updated_at,
        signer_count, native_mode, private_fingerprint_salt
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $14, $13, $13, $15, $16, $17
      )
      ON CONFLICT (envelope_id) DO NOTHING
    `,
    [
      input.envelopeId,
      input.workspaceId,
      input.organizationId,
      input.walletId,
      input.ownerAddress.toLowerCase(),
      input.businessRef,
      input.templateName,
      input.manifest,
      input.manifestSha256,
      input.sourceSha256,
      input.contactSealed,
      input.sealKeyId,
      input.now,
      input.policy,
      input.signerCount,
      input.nativeMode,
      input.privateFingerprintSalt,
    ],
  );

  return result.rowCount === 1;
}

/** Sets a column once. False when it already had a value. */
export async function setTenantOnce(
  database: DbExecutor,
  envelopeId: string,
  column:
    | "completion_emails_sent_at"
    | "completion_released_at"
    | "first_evidence"
    | "object_id"
    | "registration"
    | "second_evidence"
    | "second_released_at"
    | "sent_at"
    | "template_id",
  value: unknown,
  now: number,
): Promise<boolean> {
  const result = await database.query(
    `
      UPDATE dual_tenant_agreements
      SET ${column} = $2, updated_at = $3
      WHERE envelope_id = $1 AND ${column} IS NULL
    `,
    [envelopeId, value, now],
  );

  return result.rowCount === 1;
}

/** Gives a claimed release back, so a later run may try it again. */
export async function clearTenantClaim(
  database: DbExecutor,
  envelopeId: string,
  column: "second_released_at" | "sent_at",
  claimed: number,
): Promise<void> {
  await database.query(
    `UPDATE dual_tenant_agreements SET ${column} = NULL
     WHERE envelope_id = $1 AND ${column} = $2`,
    [envelopeId, claimed],
  );
}

export async function setTemplatePin(
  database: DbExecutor,
  envelopeId: string,
  input: { now: number; templateId: string; templateSha256: string },
): Promise<boolean> {
  const result = await database.query(
    `
      UPDATE dual_tenant_agreements
      SET template_id = $2, template_sha256 = $3, updated_at = $4
      WHERE envelope_id = $1
        AND (template_id IS NULL OR template_id = $2)
        AND (template_sha256 IS NULL OR template_sha256 = $3)
    `,
    [envelopeId, input.templateId, input.templateSha256, input.now],
  );

  return result.rowCount === 1;
}

/** Stores the agreement's sealed key. Only one live key at a time. */
export async function setAuthority(
  database: DbExecutor,
  envelopeId: string,
  input: {
    expiresAt: number;
    keyId: string;
    name: string;
    now: number;
    sealed: Buffer;
  },
): Promise<boolean> {
  const result = await database.query(
    `
      UPDATE dual_tenant_agreements
      SET authority_key_id = $2, authority_name = $3, authority_sealed = $4,
          authority_expires_at = $5, authority_destroyed_at = NULL,
          authority_revoked_at = NULL, updated_at = $6
      WHERE envelope_id = $1 AND authority_sealed IS NULL
    `,
    [
      envelopeId,
      input.keyId,
      input.name,
      input.sealed,
      input.expiresAt,
      input.now,
    ],
  );

  return result.rowCount === 1;
}

/**
 * Forgets the agreement's key: the sealed secret is cleared for good. What
 * stays is Dual's id for it, so it can still be revoked at Dual.
 */
export async function destroyAuthority(
  database: DbExecutor,
  envelopeId: string,
  now: number,
): Promise<boolean> {
  const result = await database.query(
    `
      UPDATE dual_tenant_agreements
      SET authority_sealed = NULL,
          authority_destroyed_at = COALESCE(authority_destroyed_at, $2),
          updated_at = $2
      WHERE envelope_id = $1 AND authority_sealed IS NOT NULL
    `,
    [envelopeId, now],
  );

  return result.rowCount === 1;
}

export async function markAuthorityRevoked(
  database: DbExecutor,
  envelopeId: string,
  keyId: string,
  now: number,
): Promise<void> {
  await database.query(
    `
      UPDATE dual_tenant_agreements
      SET authority_revoked_at = COALESCE(authority_revoked_at, $3),
          updated_at = $3
      WHERE envelope_id = $1 AND authority_key_id = $2
    `,
    [envelopeId, keyId, now],
  );
}

export async function noteTenantReleaseProblem(
  database: DbExecutor,
  envelopeId: string,
  problem: string | null,
  now: number,
): Promise<void> {
  await database.query(
    `UPDATE dual_tenant_agreements SET release_problem = $2, updated_at = $3
     WHERE envelope_id = $1`,
    [envelopeId, problem === null ? null : problem.slice(0, 1000), now],
  );
}

export async function listWorkspaceAgreements(
  database: DbExecutor,
  workspaceId: string,
): Promise<TenantAgreement[]> {
  const result = await database.query<AgreementRow>(
    `SELECT ${await agreementColumnsFor(database)} FROM dual_tenant_agreements
     WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 200`,
    [workspaceId],
  );

  return result.rows.map(mapAgreement);
}

/** Agreements with something still to do after their sender left. Bounded. */
export async function listOpenTenantAgreements(
  database: DbExecutor,
  limit: number,
  now: number,
): Promise<string[]> {
  const result = await database.query<{ envelopeId: string }>(
    `
      SELECT a.envelope_id AS "envelopeId"
      FROM dual_tenant_agreements a
      JOIN envelopes e ON e.id = a.envelope_id
      LEFT JOIN dual_tenant_closure_policies p ON p.envelope_id = a.envelope_id
      WHERE (
          (e.status = 'completed' OR (e.status = 'sent'
            AND (e.expires_at IS NULL OR e.expires_at > $4)))
          AND p.intent IS NULL
          AND (
            a.completion_released_at IS NULL
            OR a.completion_emails_sent_at IS NULL
            OR EXISTS (SELECT 1 FROM dual_tenant_completion_mail m
                       WHERE m.envelope_id = a.envelope_id AND (
                         m.state IN ('pending','accepted')
                         OR (m.state = 'leased' AND m.source IS NOT NULL
                             AND m.lookup_attempts < $3 AND COALESCE(m.last_checked_at, m.leased_at) <= $2)
                       ))
            OR a.registration IS NULL
          )
        )
        OR (e.status IN ('sent','completed','declined','voided') AND a.authority_sealed IS NOT NULL)
        -- Expired envelopes stay 'sent'. Once the key is cleared, only a
        -- closure still to capture or a dispatched decision needs a worker.
        OR (e.status = 'sent' AND e.expires_at <= $4 AND p.id IS NOT NULL AND p.intent IS NULL)
        OR (e.status = 'sent' AND EXISTS (
          SELECT 1 FROM dual_tenant_withdrawals w
          WHERE w.envelope_id = a.envelope_id AND w.state = 'intent'))
        OR (EXISTS (SELECT 1 FROM dual_tenant_closure_actions x
                    WHERE x.grant_id = p.id AND x.kind = 'revoke' AND x.nonce IS NOT NULL)
            AND (p.confirmed_at IS NULL OR (p.intent->>'kind' = 'declined'
                 AND a.contact_sealed IS NOT NULL AND p.notice_claimed_at IS NULL)))
      ORDER BY a.updated_at ASC
      LIMIT $1
    `,
    [limit, now - COMPLETION_MAIL_CHECK_DELAY_MS, COMPLETION_MAIL_AUTOMATIC_LOOKUPS, Math.floor(now / 1000)],
  );

  return result.rows.map((row) => row.envelopeId);
}

/**
 * Puts an agreement the worker has just looked at to the back of its queue,
 * so that agreements held or waiting on a guest do not keep the bounded
 * batch from the others.
 */
export async function touchTenantAgreement(
  database: DbExecutor,
  envelopeId: string,
  now: number,
): Promise<void> {
  await database.query(
    `UPDATE dual_tenant_agreements SET updated_at = $2 WHERE envelope_id = $1`,
    [envelopeId, now],
  );
}

/**
 * Keys whose secret is gone here but which are not yet revoked at Dual. An
 * agreement this version cannot account for (tenantPolicyOf) is left out:
 * its keys are not this version's to touch.
 */
export async function listUnrevokedAuthorities(
  database: DbExecutor,
  workspaceId: string,
  envelopeId?: string,
): Promise<Array<{ envelopeId: string; keyId: string }>> {
  const result = await database.query<{
    envelopeId: string;
    keyId: string;
    policy: string;
    recordVersion: number | string | null;
    signerCount: number | string | null;
  }>(
    `
      SELECT envelope_id AS "envelopeId", authority_key_id AS "keyId",
             policy, signer_count AS "signerCount",
             (
               SELECT e.tenant_record_version FROM envelopes e
               WHERE e.id = dual_tenant_agreements.envelope_id
             ) AS "recordVersion"
      FROM dual_tenant_agreements
      WHERE workspace_id = $1
        AND ($2::text IS NULL OR envelope_id = $2)
        AND authority_key_id IS NOT NULL
        AND authority_sealed IS NULL
        AND authority_revoked_at IS NULL
      ORDER BY updated_at ASC
      LIMIT 20
    `,
    [workspaceId, envelopeId ?? null],
  );

  return result.rows
    .filter((row) => {
      try {
        tenantPolicyOf({
          policy: row.policy,
          recordVersion: num(row.recordVersion),
          signerCount: num(row.signerCount),
        });
        return true;
      } catch {
        return false;
      }
    })
    .map(({ envelopeId, keyId }) => ({ envelopeId, keyId }));
}

// ---------------------------------------------------------------- journal

export type TenantDispatch =
  "accepted" | "intent" | "none" | "rejected" | "uncertain";

export type TenantWrite = {
  attempt: number;
  confirmedAt: number | null;
  credential: "authority" | "session";
  dataHash: string | null;
  dispatch: TenantDispatch;
  dispatchedAt: number | null;
  envelopeId: string;
  facts: Record<string, unknown> | null;
  httpStatus: number | null;
  lastProblem: string | null;
  nonce: number | null;
  objectId: string | null;
  requestSha256: string;
  resultId: string | null;
  settled: "confirmed" | "not_applied" | null;
  snapshot: StageSnapshot | null;
  step: TenantWriteStep;
};

const WRITE_COLUMNS = `
  envelope_id AS "envelopeId",
  step,
  attempt,
  credential,
  request_sha256 AS "requestSha256",
  snapshot,
  data_hash AS "dataHash",
  nonce,
  dispatch,
  settled,
  dispatched_at AS "dispatchedAt",
  http_status AS "httpStatus",
  result_id AS "resultId",
  object_id AS "objectId",
  confirmed_at AS "confirmedAt",
  facts,
  last_problem AS "lastProblem"
`;

type WriteRow = Omit<
  TenantWrite,
  "confirmedAt" | "dispatchedAt" | "nonce" | "snapshot"
> & {
  confirmedAt: number | string | null;
  dispatchedAt: number | string | null;
  nonce: number | string | null;
  snapshot: unknown;
};

function mapWrite(row: WriteRow): TenantWrite {
  return {
    ...row,
    confirmedAt: num(row.confirmedAt),
    dispatchedAt: num(row.dispatchedAt),
    nonce: num(row.nonce),
    snapshot: row.snapshot ? orderedStageSnapshot(row.snapshot) : null,
  };
}

/** Every attempt at every write of one agreement, oldest first. */
export async function readTenantWrites(
  database: DbExecutor,
  envelopeId: string,
): Promise<TenantWrite[]> {
  const result = await database.query<WriteRow>(
    `SELECT ${WRITE_COLUMNS} FROM dual_tenant_writes
     WHERE envelope_id = $1 ORDER BY step, attempt`,
    [envelopeId],
  );

  return result.rows.map(mapWrite);
}

/** Every write of every agreement of one workspace, for its list. */
export async function readWorkspaceTenantWrites(
  database: DbExecutor,
  workspaceId: string,
  envelopeIds?: readonly string[],
): Promise<TenantWrite[]> {
  const result = await database.query<WriteRow>(
    `SELECT ${WRITE_COLUMNS} FROM dual_tenant_writes
     WHERE envelope_id IN (
       SELECT envelope_id FROM dual_tenant_agreements WHERE workspace_id = $1
       ${envelopeIds ? "AND envelope_id = ANY($2::text[])" : ""}
     )
     ORDER BY envelope_id, step, attempt`,
    envelopeIds ? [workspaceId, envelopeIds] : [workspaceId],
  );

  return result.rows.map(mapWrite);
}

/**
 * The attempt that stands for one write: for a stage, its confirmed attempt
 * once there is one (a stage is confirmed once, and an attempt a stale
 * worker opened after that is never sent; see claimTenantWrite); otherwise
 * the latest attempt, or null when there has been none.
 */
export function latestWrite(
  writes: readonly TenantWrite[],
  step: TenantWriteStep,
): TenantWrite | null {
  const attempts = writes
    .filter((write) => write.step === step)
    .sort((left, right) => right.attempt - left.attempt);

  return (
    (isJournalStage(step)
      ? attempts.find((write) => write.settled === "confirmed")
      : undefined) ??
    attempts[0] ??
    null
  );
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

/**
 * Records the next attempt at a write, before anything is sent. Null when
 * another attempt at the same write is still open (at most one at a time),
 * or, for a stage, when one is already confirmed: a worker acting on what it
 * read before then never opens it again.
 */
export async function openTenantWrite(
  database: DbExecutor,
  input: {
    credential: "authority" | "session";
    dataHash?: string | null;
    envelopeId: string;
    nonce?: number | null;
    now: number;
    requestSha256: string;
    snapshot?: StageSnapshot | null;
    step: TenantWriteStep;
  },
): Promise<TenantWrite | null> {
  try {
    const result = await database.query<WriteRow>(
      `
        INSERT INTO dual_tenant_writes (
          envelope_id, step, attempt, credential, request_sha256, snapshot,
          data_hash, nonce, dispatch, created_at, updated_at
        )
        SELECT $1::text, $2::text, COALESCE(max(attempt), 0) + 1, $3::text,
               $4::text, $5::jsonb, $6::text, $7::bigint, 'none', $8::bigint,
               $8::bigint
        FROM dual_tenant_writes
        WHERE envelope_id = $1::text AND step = $2::text
        HAVING NOT ($9::boolean AND COALESCE(bool_or(settled = 'confirmed'), false))
        RETURNING ${WRITE_COLUMNS}
      `,
      [
        input.envelopeId,
        input.step,
        input.credential,
        input.requestSha256,
        input.snapshot ? JSON.stringify(input.snapshot) : null,
        input.dataHash ?? null,
        input.nonce ?? null,
        input.now,
        isJournalStage(input.step),
      ],
    );

    return result.rows[0] ? mapWrite(result.rows[0]) : null;
  } catch (error) {
    if (isUniqueViolation(error)) {
      return null;
    }

    throw error;
  }
}

/**
 * The point of no return: "none" to "intent", true for exactly one caller.
 * Only that caller sends the request, once, and nothing ever sends it again.
 * Never for an attempt already closed (another run found it unsent and
 * abandoned it), nor for a stage with a confirmed attempt: an attempt opened
 * just as another was confirmed is never sent. (While this attempt is open
 * no other can be, so no confirmation can appear after this check.)
 */
export async function claimTenantWrite(
  database: DbExecutor,
  write: Pick<TenantWrite, "attempt" | "envelopeId" | "step">,
  now: number,
): Promise<boolean> {
  const result = await database.query(
    `
      UPDATE dual_tenant_writes
      SET dispatch = 'intent', dispatched_at = $4, updated_at = $4
      WHERE envelope_id = $1 AND step = $2 AND attempt = $3 AND dispatch = 'none'
        AND settled IS NULL
        AND NOT ($5::boolean AND EXISTS (
          SELECT 1 FROM dual_tenant_writes confirmed
          WHERE confirmed.envelope_id = $1 AND confirmed.step = $2
            AND confirmed.settled = 'confirmed'
        ))
    `,
    [write.envelopeId, write.step, write.attempt, now, isJournalStage(write.step)],
  );

  return result.rowCount === 1;
}

/**
 * What the one request answered. A refusal keeps its labels in `facts`
 * (only a confirmed write's facts are ever read as a confirmation).
 */
export async function recordTenantDispatch(
  database: DbExecutor,
  write: Pick<TenantWrite, "attempt" | "envelopeId" | "step">,
  outcome: {
    dispatch: "accepted" | "rejected" | "uncertain";
    httpStatus: number | null;
    objectId?: string | null;
    problem: string | null;
    refusal?: TenantRefusal;
    resultId: string | null;
  },
  now: number,
): Promise<void> {
  await database.query(
    `
      UPDATE dual_tenant_writes
      SET dispatch = $4, http_status = $5, result_id = $6, object_id = $7,
          last_problem = $8, updated_at = $9, facts = COALESCE($10::jsonb, facts)
      WHERE envelope_id = $1 AND step = $2 AND attempt = $3 AND dispatch = 'intent'
    `,
    [
      write.envelopeId,
      write.step,
      write.attempt,
      outcome.dispatch,
      outcome.httpStatus,
      outcome.resultId,
      outcome.objectId ?? null,
      outcome.problem === null ? null : outcome.problem.slice(0, 1000),
      now,
      outcome.refusal
        ? JSON.stringify({
            refusal: {
              code: outcome.refusal.code,
              reason: outcome.refusal.reason,
              request_id: outcome.refusal.requestId,
              status: outcome.refusal.status,
            },
          })
        : null,
    ],
  );
}

const isRefusalReason = (value: unknown): value is TenantRefusalReason =>
  typeof value === "string" &&
  (TENANT_REFUSAL_REASONS as readonly string[]).includes(value);

/**
 * Why Dual refused a write, from what the journal kept; null when it did not
 * refuse it. A refusal journalled before its labels were kept still has its
 * HTTP status, and its reason reads as unrecorded.
 */
export function refusalOf(
  write: TenantWrite,
): (TenantRefusal & { permanent: boolean }) | null {
  if (write.dispatch !== "rejected") {
    return null;
  }

  const stored = write.facts?.refusal;
  const kept: Record<string, unknown> = isPlainObject(stored) ? stored : {};
  const refusal: TenantRefusal = {
    code:
      typeof kept.code === "number" && Number.isInteger(kept.code)
        ? kept.code
        : null,
    reason: isRefusalReason(kept.reason) ? kept.reason : "unrecorded",
    requestId:
      typeof kept.request_id === "string" &&
      DUAL_REQUEST_ID_PATTERN.test(kept.request_id)
        ? kept.request_id
        : null,
    status:
      typeof kept.status === "number" && Number.isInteger(kept.status)
        ? kept.status
        : write.httpStatus,
  };

  return {
    ...refusal,
    permanent: isPermanentRefusal(refusal, write.credential),
  };
}

export type StageHold = {
  /**
   * "key": Dual refused the agreement's key for this stage for good. Nothing
   * sends it again by itself; the signed-in owner may submit it, once, with
   * their own session. "owner": Dual refused the owner's own submission for
   * good too. Held, to be diagnosed; nothing sends it again.
   */
  by: "key" | "owner";
  refusal: TenantRefusal;
  /** The refused attempt, with the snapshot it carried. */
  write: TenantWrite;
};

/**
 * Whether a stage written after the sender left is held, from its journal
 * alone. Never while an attempt is open (that one is settled by reading) or
 * once one is confirmed.
 */
export function stageHold(
  writes: readonly TenantWrite[],
  step: TenantWriteStep,
): StageHold | null {
  const latest = latestWrite(writes, step);

  if (
    !latest ||
    latest.settled === "confirmed" ||
    (latest.settled === null && latest.dispatch !== "rejected")
  ) {
    return null;
  }

  let byKey: StageHold | null = null;
  let byOwner: StageHold | null = null;

  for (const write of writes.filter((candidate) => candidate.step === step)) {
    const refusal = refusalOf(write);

    if (!refusal?.permanent) {
      continue;
    }

    const hold: StageHold = {
      by: write.credential === "session" ? "owner" : "key",
      refusal,
      write,
    };

    if (hold.by === "owner") {
      byOwner = byOwner && byOwner.write.attempt > write.attempt ? byOwner : hold;
    } else {
      byKey = byKey && byKey.write.attempt > write.attempt ? byKey : hold;
    }
  }

  return byOwner ?? byKey;
}

/** A write that never left this app: it is closed without being sent. */
export async function abandonTenantWrite(
  database: DbExecutor,
  write: Pick<TenantWrite, "attempt" | "envelopeId" | "step">,
  problem: string,
  now: number,
): Promise<void> {
  await database.query(
    `
      UPDATE dual_tenant_writes
      SET settled = 'not_applied', last_problem = $4, updated_at = $5
      WHERE envelope_id = $1 AND step = $2 AND attempt = $3 AND dispatch = 'none'
    `,
    [write.envelopeId, write.step, write.attempt, problem.slice(0, 1000), now],
  );
}

/** Names what an uncertain write did, once reading has found it. */
export async function nameTenantResult(
  database: DbExecutor,
  write: Pick<TenantWrite, "attempt" | "envelopeId" | "step">,
  input: { objectId?: string | null; resultId: string },
  now: number,
): Promise<void> {
  await database.query(
    `
      UPDATE dual_tenant_writes
      SET result_id = COALESCE(result_id, $4),
          object_id = COALESCE(object_id, $5),
          updated_at = $6
      WHERE envelope_id = $1 AND step = $2 AND attempt = $3
        AND settled IS NULL
    `,
    [
      write.envelopeId,
      write.step,
      write.attempt,
      input.resultId,
      input.objectId ?? null,
      now,
    ],
  );
}

/** Provider-confirmed: written only after the exact read-back matched. */
export async function confirmTenantWrite(
  database: DbExecutor,
  write: Pick<TenantWrite, "attempt" | "envelopeId" | "step">,
  input: { facts: Record<string, unknown>; resultId: string },
  now: number,
): Promise<boolean> {
  const result = await database.query(
    `
      UPDATE dual_tenant_writes
      SET settled = 'confirmed', confirmed_at = $5, result_id = $4,
          facts = $6::jsonb, last_problem = NULL, updated_at = $5
      WHERE envelope_id = $1 AND step = $2 AND attempt = $3
        AND settled IS NULL AND dispatch IN ('accepted', 'uncertain')
    `,
    [
      write.envelopeId,
      write.step,
      write.attempt,
      input.resultId,
      now,
      JSON.stringify(input.facts),
    ],
  );

  return result.rowCount === 1;
}

/** Reading proved the write did not happen: a new attempt may be made. */
export async function settleTenantWriteNotApplied(
  database: DbExecutor,
  write: Pick<TenantWrite, "attempt" | "envelopeId" | "step">,
  problem: string,
  now: number,
): Promise<void> {
  await database.query(
    `
      UPDATE dual_tenant_writes
      SET settled = 'not_applied', last_problem = $4, updated_at = $5
      WHERE envelope_id = $1 AND step = $2 AND attempt = $3
        AND settled IS NULL AND dispatch IN ('intent', 'rejected', 'uncertain')
    `,
    [write.envelopeId, write.step, write.attempt, problem.slice(0, 1000), now],
  );
}

/**
 * A key Dual made that could not be kept (it did not read back as asked, or
 * could not be bound to the agreement): it was revoked, so its write is
 * closed and a new attempt may be made. For the key's write only; an action
 * on the event bus that was accepted is never closed this way.
 */
export async function closeRevokedAuthorityWrite(
  database: DbExecutor,
  write: Pick<TenantWrite, "attempt" | "envelopeId">,
  problem: string,
  now: number,
): Promise<void> {
  await database.query(
    `
      UPDATE dual_tenant_writes
      SET settled = 'not_applied', last_problem = $3, updated_at = $4
      WHERE envelope_id = $1 AND step = 'authority' AND attempt = $2
        AND settled IS NULL
    `,
    [write.envelopeId, write.attempt, problem.slice(0, 1000), now],
  );
}

export async function noteTenantWriteProblem(
  database: DbExecutor,
  write: Pick<TenantWrite, "attempt" | "envelopeId" | "step">,
  problem: string,
  now: number,
): Promise<void> {
  await database.query(
    `
      UPDATE dual_tenant_writes
      SET last_problem = $4, updated_at = $5
      WHERE envelope_id = $1 AND step = $2 AND attempt = $3 AND settled IS NULL
    `,
    [write.envelopeId, write.step, write.attempt, problem.slice(0, 1000), now],
  );
}

/**
 * SQL, true unless the agreement of envelope `envelopeId` (an SQL
 * expression) needs approval (its draft's setting, or one its frozen
 * manifest names) and has none kept after exact readback on Dual
 * (approval.ts). Every other agreement answers true; nothing is released
 * for one held, even with the local setting lost.
 *
 * owner-v1 answers exactly as before. member-v1 also needs the decision to
 * be the frozen approver's. The decision commits to the assignment, and
 * the account address kept for the approver is
 * never the issuer's.
 *
 * route-v1 needs every step the frozen manifest names, in order, approved
 * and kept: each by its frozen approver (the owner, or the member whose
 * kept address is never the issuer's), each committing to the whole route,
 * its place in it, and the step before it (the issued record for the
 * first; the previous step's kept approval, by its action, object and
 * state, for every other).
 */
export const approvalClearSql = (envelopeId: string) => `NOT EXISTS (
  SELECT 1 FROM dual_tenant_agreements ag
  LEFT JOIN dual_tenant_approvals ap ON ap.envelope_id = ag.envelope_id
  CROSS JOIN LATERAL (
    SELECT convert_from(ag.manifest, 'UTF8')::jsonb -> 'approval' AS policy,
           ap.receipt -> 'snapshot' AS snapshot
  ) approval
  CROSS JOIN LATERAL (
    SELECT CASE WHEN jsonb_typeof(approval.policy -> 'route') = 'array'
                THEN approval.policy -> 'route' ELSE '[]'::jsonb END AS steps
  ) route
  WHERE ag.envelope_id = ${envelopeId}
    AND (
      encode(sha256(ag.manifest), 'hex') <> ag.manifest_sha256 OR
      (ap.envelope_id IS NOT NULL OR approval.policy IS NOT NULL) AND NOT COALESCE((
        ap.decision = 'approved'
        AND ap.workspace_id = ag.workspace_id
        AND ap.policy = approval.policy ->> 'policy'
        AND ap.template_sha256 = approval.policy ->> 'template_sha256'
        AND ap.native_template_id = ap.receipt ->> 'templateId'
        AND ap.receipt ->> 'objectId' ~ '^[0-9a-f]{24}$'
        AND (ap.action_id IS NULL OR ap.receipt ->> 'actionId' = ap.action_id)
        AND approval.snapshot = ap.intent -> 'snapshot'
        AND (
          (
            ap.policy = 'owner-v1'
            AND approval.snapshot ->> 'schema' = 'signudoc-template-approval-v1'
            AND approval.snapshot ->> 'owner_address' = ag.owner_address
          ) OR (
            ap.policy = 'member-v1'
            AND approval.snapshot ->> 'schema' = 'signudoc-member-approval-v1'
            AND approval.snapshot ->> 'issuer_address' = ag.owner_address
            AND approval.snapshot ->> 'approver_address' = ap.approver_address
            AND ap.approver_address <> ag.owner_address
            AND approval.snapshot ->> 'approver_assignment_sha256' = encode(sha256(
              convert_to(ag.business_ref || ':' || ap.approver_wallet_id || ':' || ap.approver_member_id, 'UTF8')
            ), 'hex')
            AND approval.policy ->> 'approver_wallet_id' = ap.approver_wallet_id
            AND approval.policy ->> 'approver_member_id' = ap.approver_member_id
            AND ap.approver_wallet_id <> ag.wallet_id
          )
        )
        AND approval.snapshot ->> 'decision' = 'approved'
        AND approval.snapshot ->> 'business_ref' = ag.business_ref
        AND approval.snapshot ->> 'organization_id' = ag.organization_id
        AND approval.snapshot ->> 'agreement_object_id' = ag.object_id
        AND approval.snapshot ->> 'source_sha256' = ag.source_sha256
        AND approval.snapshot ->> 'manifest_sha256' = ag.manifest_sha256
        AND approval.snapshot ->> 'template_sha256' = ap.template_sha256
        AND approval.snapshot ->> 'approval_policy' = ap.policy
        AND EXISTS (
          SELECT 1 FROM dual_tenant_writes w
          WHERE w.envelope_id = ag.envelope_id AND w.step = 'issued'
            AND w.settled = 'confirmed'
            AND w.result_id = approval.snapshot ->> 'issued_action_id'
            AND w.data_hash = approval.snapshot ->> 'issued_data_hash'
        )
      ) OR (
        ${routeClearSql}
      ), false)
    )
)`;

/**
 * SQL for an approval route's commitment (approvalRouteSha256 in
 * agreement.ts), over a frozen manifest's route `route` (a jsonb array
 * expression) salted with `businessRef`. Null where there is no step.
 */
export const approvalRouteSha256Sql = (businessRef: string, route: string) => `encode(sha256(convert_to(
  ${businessRef} || ':route-v1:' || (
    SELECT string_agg(
      CASE WHEN q.x ->> 'kind' = 'owner' THEN 'owner'
           ELSE 'member:' || (q.x ->> 'approver_wallet_id') || ':' || (q.x ->> 'approver_member_id')
      END,
      '|' ORDER BY q.i)
    FROM jsonb_array_elements(${route}) WITH ORDINALITY AS q(x, i)
  ), 'UTF8')), 'hex')`;

/** SQL for an approver assignment's commitment: the SHA-256 of `parts` (a text expression). */
export const approvalAssignmentSha256Sql = (parts: string) =>
  `encode(sha256(convert_to(${parts}, 'UTF8')), 'hex')`;

/** approvalClearSql's route-v1 branch, for the row ap, agreement ag and frozen route.steps. */
const routeClearSql = `
  ap.policy = 'route-v1'
  AND approval.policy ->> 'policy' = 'route-v1'
  AND ap.workspace_id = ag.workspace_id
  AND ap.template_sha256 = approval.policy ->> 'template_sha256'
  AND ap.decision IS NULL AND ap.intent IS NULL AND ap.receipt IS NULL
  AND jsonb_array_length(route.steps) BETWEEN 2 AND 5
  AND (
    SELECT count(*) FROM dual_tenant_approval_steps c
    WHERE c.envelope_id = ag.envelope_id
  ) = jsonb_array_length(route.steps)
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(route.steps) WITH ORDINALITY AS m(frozen, n)
    LEFT JOIN dual_tenant_approval_steps s
      ON s.envelope_id = ag.envelope_id AND s.step = m.n
    LEFT JOIN dual_tenant_approval_steps p
      ON p.envelope_id = ag.envelope_id AND p.step = m.n - 1
    CROSS JOIN LATERAL (SELECT s.receipt -> 'snapshot' AS snapshot) d
    WHERE NOT COALESCE((
      s.decision = 'approved'
      AND s.native_template_id = s.receipt ->> 'templateId'
      AND s.receipt ->> 'objectId' ~ '^[0-9a-f]{24}$'
      AND (s.action_id IS NULL OR s.receipt ->> 'actionId' = s.action_id)
      AND d.snapshot = s.intent -> 'snapshot'
      AND s.kind = m.frozen ->> 'kind'
      AND d.snapshot ->> 'schema' = 'signudoc-route-approval-v1'
      AND d.snapshot ->> 'approval_policy' = 'route-v1'
      AND d.snapshot ->> 'decision' = 'approved'
      AND d.snapshot ->> 'business_ref' = ag.business_ref
      AND d.snapshot ->> 'organization_id' = ag.organization_id
      AND d.snapshot ->> 'agreement_object_id' = ag.object_id
      AND d.snapshot ->> 'source_sha256' = ag.source_sha256
      AND d.snapshot ->> 'manifest_sha256' = ag.manifest_sha256
      AND d.snapshot ->> 'template_sha256' = ap.template_sha256
      AND d.snapshot ->> 'issuer_address' = ag.owner_address
      AND d.snapshot -> 'step' = to_jsonb(m.n)
      AND d.snapshot -> 'step_count' = to_jsonb(jsonb_array_length(route.steps))
      AND d.snapshot ->> 'step_kind' = s.kind
      AND d.snapshot ->> 'route_sha256' = ${approvalRouteSha256Sql("ag.business_ref", "route.steps")}
      AND (
        (
          s.kind = 'owner'
          AND d.snapshot ->> 'approver_address' = ag.owner_address
          AND d.snapshot ->> 'approver_assignment_sha256' =
            ${approvalAssignmentSha256Sql("ag.business_ref || ':owner:' || ag.wallet_id")}
        ) OR (
          s.kind = 'member'
          AND s.approver_wallet_id = m.frozen ->> 'approver_wallet_id'
          AND s.approver_member_id = m.frozen ->> 'approver_member_id'
          AND s.approver_wallet_id <> ag.wallet_id
          AND s.approver_address <> ag.owner_address
          AND d.snapshot ->> 'approver_address' = s.approver_address
          AND d.snapshot ->> 'approver_assignment_sha256' =
            ${approvalAssignmentSha256Sql("ag.business_ref || ':' || s.approver_wallet_id || ':' || s.approver_member_id")}
        )
      )
      AND EXISTS (
        SELECT 1 FROM dual_tenant_writes w
        WHERE w.envelope_id = ag.envelope_id AND w.step = 'issued'
          AND w.settled = 'confirmed'
          AND w.result_id = d.snapshot ->> 'issued_action_id'
          AND w.data_hash = d.snapshot ->> 'issued_data_hash'
      )
      AND (
        (
          m.n = 1
          AND d.snapshot ->> 'prior_kind' = 'issued'
          AND d.snapshot ->> 'prior_action_id' = d.snapshot ->> 'issued_action_id'
          AND d.snapshot ->> 'prior_object_id' = ag.object_id
          AND d.snapshot ->> 'prior_hash' = d.snapshot ->> 'issued_data_hash'
        ) OR (
          m.n > 1
          AND p.decision = 'approved'
          AND p.receipt IS NOT NULL
          AND d.snapshot ->> 'prior_kind' = 'approval'
          AND d.snapshot ->> 'prior_action_id' = p.receipt ->> 'actionId'
          AND d.snapshot ->> 'prior_object_id' = p.receipt ->> 'objectId'
          AND d.snapshot ->> 'prior_hash' = p.receipt ->> 'stateHash'
        )
      )
    ), false)
  )`;

export async function isTenantApprovalClear(
  database: DbExecutor,
  envelopeId: string,
): Promise<boolean> {
  const row = await queryOne<{ clear: boolean }>(
    database,
    `SELECT ${approvalClearSql("$1")} AS clear`,
    [envelopeId],
  );
  return row?.clear === true;
}

// ---------------------------------------------------------------- owner-update-v2
// (db/migrations/…_dual_tenant_variable_signers.sql)

let v2TablesSeen = false;
let v2TablesMissingUntil = 0;

/** For tests that create or drop the tables. */
export function forgetTenantV2TablesForTests() {
  v2TablesSeen = false;
  v2TablesMissingUntil = 0;
}

/** Whether the tables (and columns) of 1-to-10-guest agreements are there. */
export async function tenantV2TablesExist(database: DbExecutor) {
  if (v2TablesSeen) {
    return true;
  }

  if (Date.now() < v2TablesMissingUntil) {
    return false;
  }

  const result = await database.query<{ present: boolean }>(
    `SELECT to_regclass('public.dual_tenant_invitations') IS NOT NULL AS present`,
  );

  v2TablesSeen = result.rows[0]?.present === true;
  v2TablesMissingUntil = v2TablesSeen ? 0 : Date.now() + 5_000;

  return v2TablesSeen;
}

export async function requireTenantV2Tables(database: DbExecutor) {
  if (!(await tenantV2TablesExist(database))) {
    throw new TenantError(
      "not_ready",
      "Agreements of one to ten guests need their database tables. Ask your administrator to run npm run db:migrate.",
      503,
    );
  }
}

// ---------------------------------------------------------------- routing
// (db/migrations/…_dual_tenant_parallel_routing.sql)

let routingColumnsSeen = false;
let routingColumnsMissingUntil = 0;

/** For tests that create or drop the columns. */
export function forgetTenantRoutingColumnsForTests() {
  routingColumnsSeen = false;
  routingColumnsMissingUntil = 0;
}

/**
 * Whether the routing columns are there: envelopes.tenant_routing,
 * dual_tenant_agreement_templates.routing, dual_tenant_invitations.routing
 * and signers.parallel_turn (made in the same transaction that rebuilt the
 * one-notified-signer index to leave out only a parallel agreement's
 * guests). Until they are, every agreement, draft, template and invitation
 * reads as ordered, exactly as before, and nothing parallel is saved or made.
 */
export async function tenantRoutingColumnsExist(database: DbExecutor) {
  if (routingColumnsSeen) {
    return true;
  }

  if (Date.now() < routingColumnsMissingUntil) {
    return false;
  }

  const result = await database.query<{ present: boolean }>(
    `SELECT count(*) = 4 AS present
     FROM pg_attribute
     WHERE NOT attisdropped
       AND (
         (attrelid = to_regclass('public.envelopes') AND attname = 'tenant_routing')
         OR (attrelid = to_regclass('public.dual_tenant_agreement_templates') AND attname = 'routing')
         OR (attrelid = to_regclass('public.dual_tenant_invitations') AND attname = 'routing')
         OR (attrelid = to_regclass('public.signers') AND attname = 'parallel_turn')
       )`,
  );

  routingColumnsSeen = result.rows[0]?.present === true;
  routingColumnsMissingUntil = routingColumnsSeen ? 0 : Date.now() + 5_000;

  return routingColumnsSeen;
}

export async function requireTenantRoutingColumns(database: DbExecutor) {
  if (!(await tenantRoutingColumnsExist(database))) {
    throw new TenantError(
      "not_ready",
      "Signing in any order needs its database columns. Ask your administrator to run npm run db:migrate.",
      503,
    );
  }
}

export type TenantSignerEvidence = {
  createdAt: number;
  envelopeId: string;
  evidence: Buffer;
  evidenceSha256: string;
  position: number;
  signerId: string;
  stage: string;
};

const EVIDENCE_COLUMNS = `
  envelope_id AS "envelopeId",
  position,
  signer_id AS "signerId",
  stage,
  evidence,
  evidence_sha256 AS "evidenceSha256",
  created_at AS "createdAt"
`;

type EvidenceRow = Omit<TenantSignerEvidence, "createdAt" | "position"> & {
  createdAt: number | string;
  position: number | string;
};

/** The frozen evidence of one guest of an owner-update-v2 agreement, or null. */
export async function readSignerEvidence(
  database: DbExecutor,
  envelopeId: string,
  position: number,
): Promise<TenantSignerEvidence | null> {
  const result = await database.query<EvidenceRow>(
    `SELECT ${EVIDENCE_COLUMNS} FROM dual_tenant_signer_evidence
     WHERE envelope_id = $1 AND position = $2`,
    [envelopeId, position],
  );
  const row = result.rows[0];

  return row
    ? { ...row, createdAt: Number(row.createdAt), position: Number(row.position) }
    : null;
}

/**
 * Freezes a guest's evidence: the first run to get here wins, once and for
 * all. False when the position (or the signer) already has evidence; the
 * caller then reads what is there and compares it with what it built.
 */
export async function freezeSignerEvidence(
  database: DbExecutor,
  input: Omit<TenantSignerEvidence, "createdAt"> & { now: number },
): Promise<boolean> {
  const result = await database.query(
    `
      INSERT INTO dual_tenant_signer_evidence (
        envelope_id, position, signer_id, stage, evidence, evidence_sha256,
        created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT DO NOTHING
    `,
    [
      input.envelopeId,
      input.position,
      input.signerId,
      input.stage,
      input.evidence,
      input.evidenceSha256,
      input.now,
    ],
  );

  return result.rowCount === 1;
}

export type TenantInvitationState =
  "failed" | "leased" | "pending" | "sent" | "unknown";

export type TenantInvitation = {
  activatedAt: number;
  attempts: number;
  envelopeId: string;
  lastProblem: string | null;
  leasedAt: number | null;
  messageId: string | null;
  position: number;
  predecessorActionId: string;
  predecessorStep: string;
  /**
   * The routing the turn was given under, as stored: "ordered" for every
   * invitation made before the column (and every ordered one since).
   */
  routing: string;
  sentAt: number | null;
  signerId: string;
  state: TenantInvitationState;
  tokenNonce: string;
  tokenSha256: string;
  updatedAt: number;
};

const invitationColumns = (routing: boolean) => `
  envelope_id AS "envelopeId",
  position,
  signer_id AS "signerId",
  token_nonce AS "tokenNonce",
  token_sha256 AS "tokenSha256",
  predecessor_step AS "predecessorStep",
  predecessor_action_id AS "predecessorActionId",
  ${routing ? "routing" : "'ordered'::text AS routing"},
  state,
  attempts,
  activated_at AS "activatedAt",
  leased_at AS "leasedAt",
  sent_at AS "sentAt",
  message_id AS "messageId",
  last_problem AS "lastProblem",
  updated_at AS "updatedAt"
`;

type InvitationRow = Omit<
  TenantInvitation,
  "activatedAt" | "attempts" | "leasedAt" | "position" | "sentAt" | "updatedAt"
> &
  Record<
    "activatedAt" | "attempts" | "leasedAt" | "position" | "sentAt" | "updatedAt",
    number | string | null
  >;

function mapInvitation(row: InvitationRow): TenantInvitation {
  return {
    ...row,
    activatedAt: num(row.activatedAt) ?? 0,
    attempts: num(row.attempts) ?? 0,
    leasedAt: num(row.leasedAt),
    position: num(row.position) ?? 0,
    sentAt: num(row.sentAt),
    updatedAt: num(row.updatedAt) ?? 0,
  };
}

/** An owner-update-v2 agreement's invitations, by position. */
export async function readTenantInvitations(
  database: DbExecutor,
  envelopeId: string,
): Promise<TenantInvitation[]> {
  const result = await database.query<InvitationRow>(
    `SELECT ${invitationColumns(await tenantRoutingColumnsExist(database))}
     FROM dual_tenant_invitations
     WHERE envelope_id = $1 ORDER BY position`,
    [envelopeId],
  );

  return result.rows.map(mapInvitation);
}

/**
 * Records a guest's invitation, in the transaction that gives them their
 * turn. False when that position already has one: it is never made twice.
 * An ordered invitation leaves its routing to the column's default, exactly
 * as before; a parallel one names it, and the table checks that its turn
 * rests on the mint.
 */
export async function insertTenantInvitation(
  tx: DbExecutor,
  input: Pick<
    TenantInvitation,
    | "envelopeId"
    | "position"
    | "predecessorActionId"
    | "predecessorStep"
    | "signerId"
    | "tokenNonce"
    | "tokenSha256"
  > & { now: number; routing: TenantRouting },
): Promise<boolean> {
  if (input.routing !== "ordered") {
    await requireTenantRoutingColumns(tx);
  }

  const result = await tx.query(
    input.routing !== "ordered"
      ? `
          INSERT INTO dual_tenant_invitations (
            envelope_id, position, signer_id, token_nonce, token_sha256,
            predecessor_step, predecessor_action_id, state, attempts,
            activated_at, created_at, updated_at, routing
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 0, $8, $8, $8, $9)
          ON CONFLICT DO NOTHING
        `
      : `
          INSERT INTO dual_tenant_invitations (
            envelope_id, position, signer_id, token_nonce, token_sha256,
            predecessor_step, predecessor_action_id, state, attempts,
            activated_at, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 0, $8, $8, $8)
          ON CONFLICT DO NOTHING
        `,
    [
      input.envelopeId,
      input.position,
      input.signerId,
      input.tokenNonce,
      input.tokenSha256,
      input.predecessorStep,
      input.predecessorActionId,
      input.now,
      ...(input.routing !== "ordered" ? [input.routing] : []),
    ],
  );

  return result.rowCount === 1;
}

/**
 * The point of no return for one invitation: true for exactly one caller,
 * who sends it once. Only from "pending" (never sent) or "failed" (known not
 * to have reached the mail provider): never from "leased", "sent" or
 * "unknown". Returns the attempt it was leased as, or null.
 */
export async function leaseTenantInvitation(
  database: DbExecutor,
  invitation: Pick<TenantInvitation, "envelopeId" | "position" | "tokenSha256">,
  now: number,
): Promise<number | null> {
  const result = await database.query<{ attempts: number | string }>(
    `
      UPDATE dual_tenant_invitations
      SET state = 'leased', attempts = attempts + 1, leased_at = $4,
          updated_at = $4
      WHERE envelope_id = $1 AND position = $2 AND token_sha256 = $3
        AND state IN ('pending', 'failed')
      RETURNING attempts
    `,
    [invitation.envelopeId, invitation.position, invitation.tokenSha256, now],
  );

  return result.rows[0] ? Number(result.rows[0].attempts) : null;
}

/** What the one send of a leased invitation came to. Only for that lease. */
export async function settleTenantInvitation(
  database: DbExecutor,
  lease: { attempt: number; envelopeId: string; position: number },
  outcome:
    | { messageId: string; state: "sent" }
    | { problem: string; state: "failed" | "unknown" },
  now: number,
): Promise<boolean> {
  const result = await database.query(
    `
      UPDATE dual_tenant_invitations
      SET state = $4,
          message_id = CASE WHEN $4 = 'sent' THEN $5 ELSE message_id END,
          sent_at = CASE WHEN $4 = 'sent' THEN $7::bigint ELSE sent_at END,
          last_problem = $6, updated_at = $7
      WHERE envelope_id = $1 AND position = $2 AND attempts = $3
        AND state = 'leased'
    `,
    [
      lease.envelopeId,
      lease.position,
      lease.attempt,
      outcome.state,
      outcome.state === "sent" ? outcome.messageId.slice(0, 500) : null,
      outcome.state === "sent" ? null : outcome.problem.slice(0, 1000),
      now,
    ],
  );

  return result.rowCount === 1;
}

/**
 * A lease taken before `before` whose outcome was never recorded (its run
 * stopped mid-send): whether the provider took the message is not known, so
 * it is marked so, and never sent again by itself.
 */
export async function markStaleInvitationLeases(
  database: DbExecutor,
  envelopeId: string,
  before: number,
  now: number,
  throughPosition?: number,
): Promise<void> {
  await database.query(
    `
      UPDATE dual_tenant_invitations
      SET state = 'unknown',
          last_problem = 'The run sending this invitation stopped before it recorded what the mail provider answered. Whether it was delivered is not known; it is not sent again by itself.',
          updated_at = $3
      WHERE envelope_id = $1 AND state = 'leased' AND leased_at < $2
        AND ($4::int IS NULL OR position <= $4)
    `,
    [envelopeId, before, now, throughPosition ?? null],
  );
}
