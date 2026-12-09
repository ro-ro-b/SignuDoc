import {
  queryMany,
  queryOne,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { dayNumberOf } from "../dual-contracts/due.ts";
import { isQuoteMoney } from "../dual-contracts/quote-amendment-terms.ts";
import { proveSender, type SenderPresence } from "../dual-tenant/authority.ts";
import {
  hasTenantWorkTime,
  type TenantContext,
} from "../dual-tenant/context.ts";
import { requireTenantEnvelope } from "../dual-tenant/draft.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  type ApprovedJobQuoteEvidence,
  JOB_QUOTE_LINK_CTES,
  readJobQuoteEvidence,
  readJobQuoteFamily,
  type JobQuoteEvidence,
  type JobQuoteReceipt,
} from "./evidence.ts";

type Visit = {
  date: string;
  time: string | null;
  site: string;
  assignee: string;
};

export type JobBooking = {
  id: string;
  approvalEnvelopeId: string;
  approvalFingerprint: string;
  quoteId: string;
  revision: string;
  total: string;
  receipt: JobQuoteReceipt;
  date: string;
  time: string | null;
  site: string;
  assignee: string;
  bookedAt: number;
  dispatchedAt: number | null;
  dispatchCheckedAt: number | null;
  invoiceRaisedAt: number | null;
  invoiceId: string | null;
  invoiceTest: boolean | null;
  invoiceCheckedAt: number | null;
};

export type JobBoard = {
  jobs: Array<
    Pick<
      JobBooking,
      | "approvalEnvelopeId"
      | "quoteId"
      | "revision"
      | "date"
      | "time"
      | "site"
      | "assignee"
      | "dispatchedAt"
      | "invoiceRaisedAt"
    > & { needsApprovalReview: boolean }
  >;
  truncated: boolean;
};

export type JobCard = {
  evidence: JobQuoteEvidence;
  booking: JobBooking | null;
  priorBookings: JobBooking[];
  bookingNeedsReview: boolean;
  canManage: boolean;
};

const BOOKING_FIELDS = `b.sequence::text AS id, b.approval_envelope_id AS "approvalEnvelopeId",
  b.approval_fingerprint AS "approvalFingerprint", b.quote_id AS "quoteId", b.revision, b.total, b.receipt,
  b.visit_date::text AS date, b.visit_time AS time, b.site, b.assignee, b.booked_at AS "bookedAt",
  b.dispatched_at AS "dispatchedAt", b.dispatch_checked_at AS "dispatchCheckedAt",
  i.id::text AS "invoiceId", (i.network = 'sandbox') AS "invoiceTest",
  i.raised_at AS "invoiceRaisedAt", i.checked_at AS "invoiceCheckedAt"`;
const BOOKINGS_WITH_INVOICES = `workspace_job_bookings b
  LEFT JOIN workspace_job_invoices i ON i.booking_sequence=b.sequence`;

async function requireBookingsInstalled(db: DbExecutor) {
  const tables = await queryOne<{ ready: boolean }>(
    db,
    "SELECT to_regclass('public.workspace_job_bookings') IS NOT NULL AND to_regclass('public.workspace_job_invoices') IS NOT NULL AND to_regclass('public.workspace_job_unclassified_signed_erasures') IS NOT NULL AS ready",
  );
  if (!tables?.ready) {
    throw new TenantError(
      "not_ready",
      "Job cards are temporarily unavailable.",
      503,
    );
  }
}

async function latestBooking(
  db: DbExecutor,
  workspaceId: string,
  rootEnvelopeId: string,
) {
  return queryOne<JobBooking>(
    db,
    `SELECT ${BOOKING_FIELDS}
     FROM ${BOOKINGS_WITH_INVOICES} WHERE b.workspace_id=$1 AND b.root_envelope_id=$2
     ORDER BY b.sequence DESC LIMIT 1`,
    [workspaceId, rootEnvelopeId],
  );
}

export async function listWorkspaceJobs(
  db: DbExecutor,
  workspaceId: string,
): Promise<JobBoard> {
  await requireBookingsInstalled(db);
  const rows = await queryMany<JobBoard["jobs"][number]>(
    db,
    `WITH RECURSIVE ${JOB_QUOTE_LINK_CTES}, latest AS (
       SELECT DISTINCT ON (root_envelope_id)
         sequence, approval_envelope_id, quote_id, revision, visit_date, visit_time,
         site, assignee, dispatched_at
       FROM workspace_job_bookings WHERE workspace_id=$1
       ORDER BY root_envelope_id, sequence DESC
     ), page AS (
       SELECT * FROM latest ORDER BY sequence DESC LIMIT 51
     )
     SELECT approval_envelope_id AS "approvalEnvelopeId", quote_id AS "quoteId", revision,
            visit_date::text AS date, visit_time AS time, site, assignee,
            dispatched_at AS "dispatchedAt", i.raised_at AS "invoiceRaisedAt",
            (EXISTS (SELECT 1 FROM workspace_job_unclassified_signed_erasures WHERE workspace_id=$1) OR EXISTS (
              WITH RECURSIVE ancestors(id) AS (
                SELECT page.approval_envelope_id
                UNION
                SELECT l.predecessor_id FROM ancestors a JOIN links l ON l.envelope_id=a.id
              )
              SELECT 1 FROM ancestors a
              LEFT JOIN envelopes p ON p.workspace_id=$1 AND p.id=a.id
              LEFT JOIN dual_tenant_withdrawals w ON w.workspace_id=$1 AND w.envelope_id=a.id
              LEFT JOIN links l ON l.predecessor_id=a.id
              LEFT JOIN envelopes e ON e.workspace_id=$1 AND e.id=l.envelope_id
              WHERE p.status IS DISTINCT FROM 'completed'
                OR w.state IN ('intent', 'withdrawn')
                OR (l.envelope_id NOT IN (SELECT id FROM ancestors)
                  AND (e.status IS NULL OR e.status NOT IN ('declined', 'voided')))
            )) AS "needsApprovalReview"
     FROM page LEFT JOIN workspace_job_invoices i ON i.booking_sequence=page.sequence
     ORDER BY page.sequence DESC`,
    [workspaceId],
  );
  return { jobs: rows.slice(0, 50), truncated: rows.length > 50 };
}

export async function readWorkspaceJob(
  context: TenantContext,
  workspaceId: string,
  envelopeId: string,
  canManage: boolean,
): Promise<JobCard> {
  await requireBookingsInstalled(context.database);
  const evidence = await readJobQuoteEvidence(context, workspaceId, envelopeId);
  const [booking = null, ...priorBookings] = evidence.rootEnvelopeId
    ? await queryMany<JobBooking>(
        context.database,
        `SELECT ${BOOKING_FIELDS}
         FROM ${BOOKINGS_WITH_INVOICES} WHERE b.workspace_id=$1 AND b.root_envelope_id=$2
         ORDER BY b.sequence DESC LIMIT 8`,
        [workspaceId, evidence.rootEnvelopeId],
      )
    : [];
  return {
    evidence,
    booking,
    priorBookings,
    bookingNeedsReview:
      !!booking &&
      (evidence.status !== "current_approved" ||
        booking.approvalFingerprint !== evidence.approvalFingerprint),
    canManage,
  };
}

function field(value: unknown, limit: number, label: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.trim().length > limit ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TenantError(
      "invalid_request",
      `Enter a ${label} of up to ${limit} characters.`,
      400,
    );
  }
  return value.trim();
}

function visitFrom(body: Record<string, unknown>): Visit {
  const date = typeof body.date === "string" ? body.date : "";
  if (dayNumberOf(date) === null) {
    throw new TenantError("invalid_request", "Choose a valid visit date.", 400);
  }
  const time = body.time ?? "";
  if (
    typeof time !== "string" ||
    (time !== "" && !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(time))
  ) {
    throw new TenantError("invalid_request", "Enter a valid visit time.", 400);
  }
  return {
    date,
    time: time || null,
    site: field(body.site, 240, "job site"),
    assignee: field(body.assignee, 120, "crew or assignee"),
  };
}

/** Serialize the fresh signed-basis read with the local write or export. */
export async function withCurrentJobApproval<T>(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  run: (input: {
    tx: DbExecutor;
    evidence: ApprovedJobQuoteEvidence;
    current: JobBooking | null;
  }) => Promise<T>,
): Promise<T> {
  const workspaceId = presence.workspace.id;
  await requireBookingsInstalled(context.database);
  await requireTenantEnvelope(context.database, workspaceId, envelopeId);
  const sender = await proveSender(context, presence);

  try {
    return await withTransaction(async (tx) => {
      await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
      const lock = await queryOne<{ acquired: boolean }>(
        tx,
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
        [`workspace-job:${workspaceId}`],
      );
      if (!lock?.acquired) throw jobChanged();

      const family = await readJobQuoteFamily(tx, workspaceId, envelopeId);
      if (family.status !== "candidate") {
        throw new TenantError("not_ready", family.reason, 409);
      }
      // The workspace lock also fences new links. NOWAIT avoids waiting on
      // a signing or retention transaction that already moved a local row.
      await tx.query(
        "SELECT id FROM envelopes WHERE workspace_id=$1 AND id=ANY($2) ORDER BY id FOR SHARE NOWAIT",
        [workspaceId, family.familyIds],
      );
      await tx.query(
        "SELECT envelope_id FROM dual_tenant_agreements WHERE workspace_id=$1 AND envelope_id=ANY($2) ORDER BY envelope_id FOR SHARE NOWAIT",
        [workspaceId, family.familyIds],
      );
      const evidence = await readJobQuoteEvidence(
        context,
        workspaceId,
        envelopeId,
        tx,
      );
      if (evidence.status !== "current_approved") {
        throw new TenantError("not_ready", evidence.reason, 409);
      }
      if (
        evidence.receipt.organizationId !== sender.organizationId ||
        evidence.receipt.ownerAddress.toLowerCase() !== sender.address
      ) {
        throw new TenantError(
          "mismatch",
          "This approval belongs to a different workspace owner.",
          409,
        );
      }
      if (!hasTenantWorkTime(context)) throw jobChanged();
      const current = await latestBooking(
        tx,
        workspaceId,
        evidence.rootEnvelopeId,
      );
      return run({ tx, evidence, current });
    }, context.database);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "55P03"
    ) {
      throw jobChanged();
    }
    throw error;
  }
}

function jobChanged() {
  return new TenantError(
    "conflict",
    "Another job or quote change is in progress. Recheck approval and try again.",
    409,
  );
}

const currencyCode: Record<string, string> = {
  A$: "AUD",
  AU$: "AUD",
  US$: "USD",
  NZ$: "NZD",
  CA$: "CAD",
  "£": "GBP",
  "€": "EUR",
};

export function signedInvoiceAmount(total: string) {
  if (!isQuoteMoney(total)) return null;
  const match =
    /^(A\$|AU\$|US\$|NZ\$|CA\$|[£€]|AUD|USD|NZD|CAD|GBP|EUR)\s*([0-9,]+)(?:\.([0-9]{2}))?$/.exec(
      total,
    );
  if (!match || match[0] !== total) return null;
  const units = match[2].replaceAll(",", "");
  if (units.length > 38) return null;
  const currency = currencyCode[match[1]] ?? match[1];
  const fractional = match[3] ?? "00";
  return {
    currency,
    amount: `${units}.${fractional}`,
    amountMinor: `${units}${fractional}`.replace(/^0+(?=\d)/, ""),
  };
}

function internalInvoicePaymentDue(
  network: "mainnet" | "sandbox",
): false | null {
  return network === "sandbox" ? false : null;
}

export async function updateWorkspaceJob(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  body: Record<string, unknown>,
): Promise<JobBooking> {
  const action = body.action;
  const fingerprint = body.approvalFingerprint;
  if (
    (action !== "book" &&
      action !== "dispatch" &&
      action !== "raise_invoice") ||
    body.confirm !== true ||
    typeof fingerprint !== "string" ||
    !/^[0-9a-f]{64}$/.test(fingerprint)
  ) {
    throw new TenantError(
      "invalid_request",
      "Review and confirm the current quote approval.",
      400,
    );
  }
  const allowed = ["action", "confirm", "approvalFingerprint"];
  if (action === "book") allowed.push("date", "time", "site", "assignee");
  if (Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new TenantError(
      "invalid_request",
      "Unexpected job handoff fields.",
      400,
    );
  }
  const visit = action === "book" ? visitFrom(body) : null;
  const workspaceId = presence.workspace.id;

  return withCurrentJobApproval(
    context,
    presence,
    envelopeId,
    async ({ tx, evidence, current }) => {
      if (evidence.approvalFingerprint !== fingerprint) {
        throw new TenantError(
          "mismatch",
          "The current approval differs from the one reviewed. Recheck before proceeding.",
          409,
        );
      }
      const { rootEnvelopeId: rootId } = evidence;
      if (visit) {
        if (current?.approvalFingerprint === fingerprint) {
          if (
            current.date === visit.date &&
            current.time === visit.time &&
            current.site === visit.site &&
            current.assignee === visit.assignee
          )
            return current;
          throw new TenantError(
            "conflict",
            "This approved revision already has a booking. Review the saved booking.",
            409,
          );
        }
        const booked = await queryOne<{ id: string }>(
          tx,
          `INSERT INTO workspace_job_bookings
           (workspace_id, root_envelope_id, approval_envelope_id, approval_fingerprint,
            quote_id, revision, total, receipt, visit_date, visit_time, site, assignee, booked_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING sequence::text AS id`,
          [
            workspaceId,
            rootId,
            envelopeId,
            fingerprint,
            evidence.quoteId,
            evidence.revision,
            evidence.total,
            JSON.stringify(evidence.receipt),
            visit.date,
            visit.time,
            visit.site,
            visit.assignee,
            context.now(),
          ],
        );
        const saved = booked && (await latestBooking(tx, workspaceId, rootId));
        if (saved?.id === booked?.id && saved) return saved;
        throw new TenantError(
          "conflict",
          "The booking could not be saved. Reload this job.",
          409,
        );
      }

      if (!current || current.approvalFingerprint !== fingerprint) {
        throw new TenantError(
          "conflict",
          "Review and book the current approved revision first.",
          409,
        );
      }
      if (
        current.approvalEnvelopeId !== envelopeId ||
        current.total !== evidence.total ||
        !sameReceipt(current.receipt, evidence.receipt)
      ) {
        throw new TenantError(
          "mismatch",
          "The booking and verified approval differ. Review the booking.",
          409,
        );
      }
      if (action === "dispatch") {
        if (current.dispatchedAt !== null) return current;
        await tx.query(
          `UPDATE workspace_job_bookings SET dispatched_at=$3, dispatch_checked_at=$4
         WHERE workspace_id=$1 AND sequence=$2`,
          [workspaceId, current.id, context.now(), evidence.receipt.checkedAt],
        );
      } else {
        const amount = signedInvoiceAmount(evidence.total);
        if (!amount)
          throw new TenantError(
            "not_ready",
            "The approved total cannot be invoiced.",
            409,
          );
        if (current.invoiceId) {
          await requireCurrentInvoice(tx, current, evidence);
          return current;
        }
        const network = workspaceNetwork(context.transport.bases);
        const now = context.now();
        await tx.query(
          `UPDATE workspace_job_invoices i SET superseded_at=$3
         FROM workspace_job_bookings b
         WHERE i.booking_sequence=b.sequence AND b.workspace_id=$1 AND b.root_envelope_id=$2
           AND i.superseded_at IS NULL`,
          [workspaceId, rootId, now],
        );
        await tx.query(
          `INSERT INTO workspace_job_invoices
           (booking_sequence, network, payment_due, currency, amount_minor, signed_scope, raised_at, checked_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            current.id,
            network,
            internalInvoicePaymentDue(network),
            amount.currency,
            amount.amountMinor,
            JSON.stringify(invoiceScope(evidence)),
            now,
            evidence.receipt.checkedAt,
          ],
        );
      }
      const updated = await latestBooking(tx, workspaceId, rootId);
      if (updated?.id === current.id) return updated;
      throw jobChanged();
    },
  );
}

function sameReceipt(saved: JobQuoteReceipt, current: JobQuoteReceipt) {
  return (
    saved.businessRef === current.businessRef &&
    saved.organizationId === current.organizationId &&
    saved.ownerAddress === current.ownerAddress &&
    saved.objectId === current.objectId &&
    saved.templateId === current.templateId &&
    saved.actionId === current.actionId &&
    saved.sourceSha256 === current.sourceSha256 &&
    saved.finalSha256 === current.finalSha256
  );
}

function invoiceScope(evidence: ApprovedJobQuoteEvidence) {
  return evidence.scope.map(({ envelopeId, revision, businessRef, pages }) => ({
    envelopeId,
    revision,
    businessRef,
    pages,
  }));
}

export async function requireCurrentInvoice(
  tx: DbExecutor,
  booking: JobBooking,
  evidence: ApprovedJobQuoteEvidence,
) {
  if (
    booking.approvalEnvelopeId !== evidence.currentEnvelopeId ||
    booking.approvalFingerprint !== evidence.approvalFingerprint ||
    booking.total !== evidence.total ||
    !sameReceipt(booking.receipt, evidence.receipt)
  ) {
    throw new TenantError(
      "mismatch",
      "The invoice and verified approval differ. Review the booking.",
      409,
    );
  }
  const stored = await queryOne<{
    id: string;
    currency: string;
    amountMinor: string;
    signedScope: unknown;
    network: "mainnet" | "sandbox";
    paymentDue: boolean | null;
  }>(
    tx,
    `SELECT id::text, network, currency, amount_minor::text AS "amountMinor", signed_scope AS "signedScope",
      payment_due AS "paymentDue" FROM workspace_job_invoices
      WHERE booking_sequence=$1 AND superseded_at IS NULL`,
    [booking.id],
  );
  const amount = signedInvoiceAmount(evidence.total);
  if (
    !stored ||
    stored.id !== booking.invoiceId ||
    (stored.network === "sandbox") !== booking.invoiceTest ||
    (stored.network === "sandbox" && stored.paymentDue !== false) ||
    !amount ||
    stored.currency !== amount.currency ||
    stored.amountMinor !== amount.amountMinor ||
    canonicalJson(stored.signedScope) !== canonicalJson(invoiceScope(evidence))
  ) {
    throw new TenantError(
      "not_ready",
      "The raised invoice could not be confirmed against the latest signed quote.",
      409,
    );
  }
  return { ...amount, paymentDue: internalInvoicePaymentDue(stored.network) };
}
