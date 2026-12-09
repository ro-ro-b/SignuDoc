import type { DbExecutor } from "../db/connection.ts";
import { DualHumanError } from "./protocol.ts";

// Which envelopes were sent through the Dual gate, kept in the database
// beside the envelope itself (db/migrations/…_dual_human_enrollments.sql).
// The gates ask this table first, so an enrolled envelope stays held when
// DUAL_HUMAN_REF is unset or changed, or the ceremony directory is moved,
// emptied or lost. Only the operator's release opens what it holds.

export type DualHumanEnrollment = {
  businessRef: string;
  completionReleasedAt: number | null;
  envelopeId: string;
  manifestSha256: string;
};

// Whether the table exists. Once seen it is there for good; while it is
// missing (the migration has not been applied) nothing can be enrolled, and
// it is looked for again at most every few seconds.
let tableSeen = false;
let tableMissingUntil = 0;
const RECHECK_MS = 5_000;

/** For tests that create or drop the table. */
export function forgetEnrollmentTableForTests() {
  tableSeen = false;
  tableMissingUntil = 0;
}

export async function enrollmentTableExists(
  database: DbExecutor,
): Promise<boolean> {
  if (tableSeen) {
    return true;
  }

  if (Date.now() < tableMissingUntil) {
    return false;
  }

  const result = await database.query<{ present: boolean }>(
    `SELECT to_regclass('public.dual_human_enrollments') IS NOT NULL AS present`,
  );

  tableSeen = result.rows[0]?.present === true;
  tableMissingUntil = tableSeen ? 0 : Date.now() + RECHECK_MS;

  return tableSeen;
}

/** The envelope's enrollment, or null for an envelope that has none. */
export async function readEnrollment(
  envelopeId: string,
  database: DbExecutor,
): Promise<DualHumanEnrollment | null> {
  if (!(await enrollmentTableExists(database))) {
    return null;
  }

  const result = await database.query<DualHumanEnrollment>(
    `
      SELECT
        envelope_id AS "envelopeId",
        business_ref AS "businessRef",
        manifest_sha256 AS "manifestSha256",
        completion_released_at AS "completionReleasedAt"
      FROM dual_human_enrollments
      WHERE envelope_id = $1
    `,
    [envelopeId],
  );

  return result.rows[0] ?? null;
}

/**
 * Enrolls the envelope, or confirms that it already is enrolled as the same
 * agreement. Run in the transaction that sends the envelope, so an envelope
 * is never out for signature through the gate without its row.
 */
export async function enroll(
  database: DbExecutor,
  input: {
    businessRef: string;
    /** For an envelope whose files an earlier version already released. */
    completionReleased?: boolean;
    envelopeId: string;
    manifestSha256: string;
  },
): Promise<"already" | "now"> {
  if (!(await enrollmentTableExists(database))) {
    throw new DualHumanError(
      "MIGRATION_NEEDED",
      "Dual single-agreement mode needs its database table. Apply the migrations (npm run db:migrate) and try again.",
      500,
    );
  }

  const inserted = await database.query(
    `
      INSERT INTO dual_human_enrollments (
        envelope_id, business_ref, manifest_sha256, completion_released_at
      )
      VALUES (
        $1, $2, $3,
        CASE WHEN $4 THEN extract(epoch from now())::bigint ELSE NULL END
      )
      ON CONFLICT (envelope_id) DO NOTHING
    `,
    [
      input.envelopeId,
      input.businessRef,
      input.manifestSha256,
      input.completionReleased === true,
    ],
  );

  if (inserted.rowCount === 1) {
    return "now";
  }

  const existing = await readEnrollment(input.envelopeId, database);

  if (
    existing?.businessRef !== input.businessRef ||
    existing.manifestSha256 !== input.manifestSha256
  ) {
    throw new DualHumanError(
      "ENROLLMENT_CONFLICT",
      "This envelope is already enrolled as a different Dual agreement. Stop and investigate.",
    );
  }

  return "already";
}

/** Opens the finished files. Called only by the operator's release. */
export async function markCompletionReleased(
  database: DbExecutor,
  envelopeId: string,
): Promise<void> {
  await database.query(
    `
      UPDATE dual_human_enrollments
      SET completion_released_at =
        COALESCE(completion_released_at, extract(epoch from now())::bigint)
      WHERE envelope_id = $1
    `,
    [envelopeId],
  );
}

/**
 * Puts back when the buyer was released, for a row that was made after
 * that release. Never changes a time already there. The column is for the
 * record only: nothing is gated on it.
 */
export async function restoreBuyerReleasedAt(
  database: DbExecutor,
  envelopeId: string,
  releasedAt: number,
): Promise<boolean> {
  const result = await database.query(
    `
      UPDATE dual_human_enrollments
      SET buyer_released_at = $2
      WHERE envelope_id = $1
        AND buyer_released_at IS NULL
    `,
    [envelopeId, releasedAt],
  );

  return result.rowCount === 1;
}

export async function markBuyerReleased(
  database: DbExecutor,
  envelopeId: string,
): Promise<void> {
  await database.query(
    `
      UPDATE dual_human_enrollments
      SET buyer_released_at =
        COALESCE(buyer_released_at, extract(epoch from now())::bigint)
      WHERE envelope_id = $1
    `,
    [envelopeId],
  );
}
