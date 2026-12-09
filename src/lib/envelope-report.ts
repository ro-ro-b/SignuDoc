import { z } from "zod";

import { csvLine, CSV_BYTE_ORDER_MARK } from "./csv.ts";
import {
  type DbExecutor,
  getDb,
  queryMany,
  queryOne,
} from "./db/connection.ts";
import type { EnvelopeStatus } from "./types/domain.ts";

// The sender's envelope status report: every envelope they own, where each
// one stands, who it is waiting on and when it runs out, with real counts
// from the database and a CSV of exactly what the filters match.
//
// Everything is scoped to one sender by user_id in SQL. Nothing here reads
// another account's envelopes, and nothing here changes anything.

const SECONDS_PER_DAY = 24 * 60 * 60;

export const reportStatusFilters = [
  "all",
  "draft",
  "waiting",
  "expired",
  "completed",
  "declined",
  "voided",
] as const;

export const reportDeadlineFilters = [
  "any",
  "next_3_days",
  "next_7_days",
  "next_30_days",
  "passed",
  "none",
] as const;

export const REPORT_PAGE_SIZES = [25, 50, 100] as const;
export const DEFAULT_REPORT_PAGE_SIZE = 25;

export type ReportStatusFilter = (typeof reportStatusFilters)[number];
export type ReportDeadlineFilter = (typeof reportDeadlineFilters)[number];
export type ReportState = Exclude<ReportStatusFilter, "all">;

export const REPORT_STATUS_LABELS: Record<ReportStatusFilter, string> = {
  all: "All",
  completed: "Completed",
  declined: "Declined",
  draft: "Drafts",
  expired: "Expired",
  voided: "Voided",
  waiting: "Out for signature",
};

export const REPORT_STATE_LABELS: Record<ReportState, string> = {
  completed: "Completed",
  declined: "Declined",
  draft: "Draft",
  expired: "Expired",
  voided: "Voided",
  waiting: "Out for signature",
};

export const REPORT_DEADLINE_LABELS: Record<ReportDeadlineFilter, string> = {
  any: "Any deadline",
  next_3_days: "Due within 3 days",
  next_7_days: "Due within 7 days",
  next_30_days: "Due within 30 days",
  none: "No deadline set",
  passed: "Deadline passed",
};

const DEADLINE_WINDOW_DAYS: Partial<Record<ReportDeadlineFilter, number>> = {
  next_3_days: 3,
  next_7_days: 7,
  next_30_days: 30,
};

function firstValue(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

function textFilter(maxLength: number) {
  return z.preprocess((value) => {
    const first = firstValue(value);

    return typeof first === "string"
      ? first
          .replace(/[\u0000-\u001f\u007f]/g, " ")
          .trim()
          .slice(0, maxLength)
      : "";
  }, z.string());
}

function enumFilter<T extends readonly [string, ...string[]]>(
  values: T,
  fallback: T[number],
) {
  return z.preprocess((value) => {
    const first = firstValue(value);

    return typeof first === "string" && values.includes(first)
      ? first
      : fallback;
  }, z.enum(values));
}

// Read from the address bar, so anything odd falls back to the default
// rather than failing the page.
export const envelopeReportFiltersSchema = z.object({
  deadline: enumFilter(reportDeadlineFilters, "any"),
  page: z.preprocess((value) => {
    const page = Number(firstValue(value));

    return Number.isInteger(page) && page >= 1 && page <= 100_000 ? page : 1;
  }, z.number().int().positive()),
  pageSize: z.preprocess((value) => {
    const size = Number(firstValue(value));

    return (REPORT_PAGE_SIZES as readonly number[]).includes(size)
      ? size
      : DEFAULT_REPORT_PAGE_SIZE;
  }, z.number().int().positive()),
  recipient: textFilter(160),
  status: enumFilter(reportStatusFilters, "all"),
  title: textFilter(160),
});

export type EnvelopeReportFilters = z.infer<typeof envelopeReportFiltersSchema>;

export const DEFAULT_REPORT_FILTERS: EnvelopeReportFilters =
  envelopeReportFiltersSchema.parse({});

/** Filters from a page's searchParams or a request's URLSearchParams. */
export function parseEnvelopeReportFilters(
  input: URLSearchParams | Record<string, string | string[] | undefined>,
): EnvelopeReportFilters {
  const record =
    input instanceof URLSearchParams ? Object.fromEntries(input) : input;

  return envelopeReportFiltersSchema.parse(record);
}

/** True when anything narrows the report beyond "every envelope". */
export function hasActiveReportFilters(filters: EnvelopeReportFilters) {
  return (
    filters.status !== "all" ||
    filters.deadline !== "any" ||
    filters.recipient.length > 0 ||
    filters.title.length > 0
  );
}

/**
 * The query string for these filters, leaving out defaults, so that links
 * stay short and the CSV link matches the page exactly.
 */
export function buildReportQueryString(
  filters: EnvelopeReportFilters,
  overrides: Partial<EnvelopeReportFilters> = {},
): string {
  const merged = { ...filters, ...overrides };
  const params = new URLSearchParams();

  if (merged.status !== "all") params.set("status", merged.status);
  if (merged.deadline !== "any") params.set("deadline", merged.deadline);
  if (merged.recipient) params.set("recipient", merged.recipient);
  if (merged.title) params.set("title", merged.title);
  if (merged.pageSize !== DEFAULT_REPORT_PAGE_SIZE) {
    params.set("pageSize", String(merged.pageSize));
  }
  if (merged.page > 1) params.set("page", String(merged.page));

  const query = params.toString();

  return query ? `?${query}` : "";
}

function escapeLike(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}

type SqlParts = { clauses: string[]; values: unknown[] };

function param(parts: SqlParts, value: unknown): string {
  parts.values.push(value);

  return `$${String(parts.values.length)}`;
}

/**
 * The WHERE clauses every query of the report shares. The status filter is
 * left out when `withStatus` is false, so the status counts can be taken
 * within the other filters.
 */
function buildWhere(
  userId: string,
  filters: EnvelopeReportFilters,
  now: number,
  { withStatus }: { withStatus: boolean },
): SqlParts {
  const parts: SqlParts = { clauses: [], values: [] };

  parts.clauses.push(`e.user_id = ${param(parts, userId)}`);

  if (withStatus && filters.status !== "all") {
    if (filters.status === "waiting") {
      parts.clauses.push(
        `e.status = 'sent' AND (e.expires_at IS NULL OR e.expires_at > ${param(parts, now)})`,
      );
    } else if (filters.status === "expired") {
      parts.clauses.push(
        `e.status = 'sent' AND e.expires_at <= ${param(parts, now)}`,
      );
    } else {
      parts.clauses.push(`e.status = ${param(parts, filters.status)}`);
    }
  }

  // A deadline only bites while an envelope is out for signature.
  const windowDays = DEADLINE_WINDOW_DAYS[filters.deadline];

  if (windowDays) {
    parts.clauses.push(
      `e.status = 'sent' AND e.expires_at > ${param(parts, now)} AND e.expires_at <= ${param(parts, now + windowDays * SECONDS_PER_DAY)}`,
    );
  } else if (filters.deadline === "passed") {
    parts.clauses.push(
      `e.status = 'sent' AND e.expires_at <= ${param(parts, now)}`,
    );
  } else if (filters.deadline === "none") {
    parts.clauses.push(`e.status = 'sent' AND e.expires_at IS NULL`);
  }

  if (filters.recipient) {
    const pattern = param(
      parts,
      `%${escapeLike(filters.recipient.toLowerCase())}%`,
    );

    // The current recipient: the signer whose turn it is.
    parts.clauses.push(`EXISTS (
      SELECT 1
      FROM signers s
      WHERE s.envelope_id = e.id
        AND s.role = 'signer'
        AND s.status = 'notified'
        AND (lower(s.email) LIKE ${pattern} ESCAPE '\\' OR lower(s.name) LIKE ${pattern} ESCAPE '\\')
    )`);
  }

  if (filters.title) {
    parts.clauses.push(
      `lower(e.title) LIKE ${param(parts, `%${escapeLike(filters.title.toLowerCase())}%`)} ESCAPE '\\'`,
    );
  }

  return parts;
}

function buildOrderBy(filters: EnvelopeReportFilters): string {
  if (DEADLINE_WINDOW_DAYS[filters.deadline]) {
    return "e.expires_at ASC, e.id ASC";
  }

  if (filters.deadline === "passed" || filters.status === "expired") {
    return "e.expires_at DESC, e.id DESC";
  }

  return "e.created_at DESC, e.id DESC";
}

export function describeReportOrder(filters: EnvelopeReportFilters): string {
  if (DEADLINE_WINDOW_DAYS[filters.deadline]) {
    return "Soonest deadline first";
  }

  if (filters.deadline === "passed" || filters.status === "expired") {
    return "Most recently expired first";
  }

  return "Newest first";
}

export type ReportStatusCounts = Record<ReportStatusFilter, number>;

type ReportRowRecord = {
  completedAt: number | null;
  createdAt: number;
  currentEmail: string | null;
  currentName: string | null;
  declinedAt: number | null;
  declinedByEmail: string | null;
  declinedByName: string | null;
  expiresAt: number | null;
  id: string;
  sentAt: number | null;
  signedCount: number;
  signerCount: number;
  status: EnvelopeStatus;
  title: string;
  updatedAt: number;
  voidedAt: number | null;
};

export type EnvelopeReportRow = ReportRowRecord & {
  deadline: ReportDeadline;
  progressLabel: string;
  state: ReportState;
  stateLabel: string;
};

export type ReportDeadline =
  | { kind: "none" }
  | {
      at: number;
      /** "in 3 days", "in 5 hours", "2 days ago" */
      relative: string;
      kind: "closed" | "open" | "passed" | "soon";
    };

export type EnvelopeReport = {
  counts: ReportStatusCounts;
  filters: EnvelopeReportFilters;
  /** Counted with every filter, the status included. */
  matchingCount: number;
  now: number;
  orderLabel: string;
  page: number;
  pageCount: number;
  rows: EnvelopeReportRow[];
};

const ROW_COLUMNS = `
  e.id,
  e.title,
  e.status,
  e.created_at AS "createdAt",
  e.sent_at AS "sentAt",
  e.completed_at AS "completedAt",
  e.declined_at AS "declinedAt",
  e.voided_at AS "voidedAt",
  e.expires_at AS "expiresAt",
  e.updated_at AS "updatedAt",
  current_signer.name AS "currentName",
  current_signer.email AS "currentEmail",
  decliner.name AS "declinedByName",
  decliner.email AS "declinedByEmail",
  (
    SELECT count(*) FROM signers s
    WHERE s.envelope_id = e.id AND s.role = 'signer'
  )::int AS "signerCount",
  (
    SELECT count(*) FROM signers s
    WHERE s.envelope_id = e.id AND s.role = 'signer' AND s.status = 'signed'
  )::int AS "signedCount"
`;

// Copy recipients share the signers table (role 'cc'); they never sign, so
// every count and name here is of signers only.

const ROW_JOINS = `
  LEFT JOIN LATERAL (
    SELECT s.name, s.email
    FROM signers s
    WHERE s.envelope_id = e.id AND s.role = 'signer' AND s.status = 'notified'
    ORDER BY s.sign_order ASC
    LIMIT 1
  ) current_signer ON true
  LEFT JOIN LATERAL (
    SELECT s.name, s.email
    FROM signers s
    WHERE s.envelope_id = e.id AND s.role = 'signer' AND s.status = 'declined'
    ORDER BY s.declined_at DESC NULLS LAST, s.sign_order ASC
    LIMIT 1
  ) decliner ON true
`;

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

export function describeRelativeTime(at: number, now: number): string {
  const seconds = at - now;
  const absolute = Math.abs(seconds);
  const days = Math.floor(absolute / SECONDS_PER_DAY);
  const hours = Math.floor(absolute / 3600);
  const span =
    days >= 1
      ? plural(days, "day")
      : hours >= 1
        ? plural(hours, "hour")
        : "less than an hour";

  return seconds >= 0 ? `in ${span}` : `${span} ago`;
}

function readState(record: ReportRowRecord, now: number): ReportState {
  if (record.status === "sent") {
    return typeof record.expiresAt === "number" && record.expiresAt <= now
      ? "expired"
      : "waiting";
  }

  return record.status;
}

function readDeadline(
  record: ReportRowRecord,
  state: ReportState,
  now: number,
): ReportDeadline {
  if (typeof record.expiresAt !== "number") {
    return { kind: "none" };
  }

  const relative = describeRelativeTime(record.expiresAt, now);

  if (state === "expired") {
    return { at: record.expiresAt, kind: "passed", relative };
  }

  if (state !== "waiting") {
    return { at: record.expiresAt, kind: "closed", relative };
  }

  return {
    at: record.expiresAt,
    kind: record.expiresAt - now <= 3 * SECONDS_PER_DAY ? "soon" : "open",
    relative,
  };
}

function describeProgress(record: ReportRowRecord, state: ReportState) {
  if (record.signerCount === 0) {
    return "No signers";
  }

  switch (state) {
    case "draft":
      return `${plural(record.signerCount, "signer")} added`;
    case "completed":
      return `All ${String(record.signerCount)} signed`;
    default:
      return `${String(record.signedCount)} of ${String(record.signerCount)} signed`;
  }
}

function toReportRow(record: ReportRowRecord, now: number): EnvelopeReportRow {
  const state = readState(record, now);

  return {
    ...record,
    deadline: readDeadline(record, state, now),
    progressLabel: describeProgress(record, state),
    state,
    stateLabel: REPORT_STATE_LABELS[state],
  };
}

async function countByStatus(
  userId: string,
  filters: EnvelopeReportFilters,
  now: number,
  database: DbExecutor,
): Promise<ReportStatusCounts> {
  const where = buildWhere(userId, filters, now, { withStatus: false });
  const nowParam = param(where, now);
  const row = await queryOne<ReportStatusCounts>(
    database,
    `
      SELECT
        count(*)::int AS "all",
        count(*) FILTER (WHERE e.status = 'draft')::int AS draft,
        count(*) FILTER (
          WHERE e.status = 'sent' AND (e.expires_at IS NULL OR e.expires_at > ${nowParam})
        )::int AS waiting,
        count(*) FILTER (
          WHERE e.status = 'sent' AND e.expires_at <= ${nowParam}
        )::int AS expired,
        count(*) FILTER (WHERE e.status = 'completed')::int AS completed,
        count(*) FILTER (WHERE e.status = 'declined')::int AS declined,
        count(*) FILTER (WHERE e.status = 'voided')::int AS voided
      FROM envelopes e
      WHERE ${where.clauses.join(" AND ")}
    `,
    where.values,
  );

  return (
    row ?? {
      all: 0,
      completed: 0,
      declined: 0,
      draft: 0,
      expired: 0,
      voided: 0,
      waiting: 0,
    }
  );
}

/** One page of the report, with the counts behind it. */
export async function getEnvelopeReport(
  userId: string,
  input: Partial<EnvelopeReportFilters> = {},
  {
    database = getDb(),
    now = Math.floor(Date.now() / 1000),
  }: { database?: DbExecutor; now?: number } = {},
): Promise<EnvelopeReport> {
  const filters = envelopeReportFiltersSchema.parse(input);
  const counts = await countByStatus(userId, filters, now, database);
  const matchingCount = counts[filters.status];
  const pageCount = Math.max(1, Math.ceil(matchingCount / filters.pageSize));
  // A page past the end, from an old link, shows the last one instead.
  const page = Math.min(filters.page, pageCount);
  const where = buildWhere(userId, filters, now, { withStatus: true });
  const limit = param(where, filters.pageSize);
  const offset = param(where, (page - 1) * filters.pageSize);
  const records =
    matchingCount === 0
      ? []
      : await queryMany<ReportRowRecord>(
          database,
          `
            SELECT ${ROW_COLUMNS}
            FROM envelopes e
            ${ROW_JOINS}
            WHERE ${where.clauses.join(" AND ")}
            ORDER BY ${buildOrderBy(filters)}
            LIMIT ${limit} OFFSET ${offset}
          `,
          where.values,
        );

  return {
    counts,
    filters: { ...filters, page },
    matchingCount,
    now,
    orderLabel: describeReportOrder(filters),
    page,
    pageCount,
    rows: records.map((record) => toReportRow(record, now)),
  };
}

/** How many envelopes the sender has in all. */
export async function countEnvelopesForUser(
  userId: string,
  database: DbExecutor = getDb(),
): Promise<number> {
  const row = await queryOne<{ total: number }>(
    database,
    `SELECT count(*)::int AS total FROM envelopes WHERE user_id = $1`,
    [userId],
  );

  return row?.total ?? 0;
}

function isoTime(timestamp: number | null | undefined): string {
  return typeof timestamp === "number"
    ? new Date(timestamp * 1000).toISOString().replace(/\.000Z$/, "Z")
    : "";
}

export const REPORT_CSV_COLUMNS = [
  "Envelope ID",
  "Title",
  "Status",
  "Signing progress",
  "Waiting on (name)",
  "Waiting on (email)",
  "Declined by",
  "Created (UTC)",
  "Sent (UTC)",
  "Deadline (UTC)",
  "Deadline",
  "Completed (UTC)",
  "Declined (UTC)",
  "Voided (UTC)",
  "Last updated (UTC)",
  "Signers",
  "Signed",
  "Link",
] as const;

function describeDeadlineForCsv(row: EnvelopeReportRow): string {
  switch (row.deadline.kind) {
    case "none":
      return row.state === "draft" ? "Set when sent" : "None";
    case "passed":
      return `Passed ${row.deadline.relative}`;
    case "closed":
      return "No longer applies";
    default:
      return `Due ${row.deadline.relative}`;
  }
}

export function buildReportCsvLine(
  row: EnvelopeReportRow,
  appUrl: string | null,
): string {
  return csvLine([
    row.id,
    row.title,
    row.stateLabel,
    row.progressLabel,
    row.currentName ?? "",
    row.currentEmail ?? "",
    row.declinedByEmail
      ? `${row.declinedByName ?? ""} <${row.declinedByEmail}>`.trim()
      : "",
    isoTime(row.createdAt),
    isoTime(row.sentAt),
    isoTime(row.expiresAt),
    describeDeadlineForCsv(row),
    isoTime(row.completedAt),
    isoTime(row.declinedAt),
    isoTime(row.voidedAt),
    isoTime(row.updatedAt),
    row.signerCount,
    row.signedCount,
    appUrl
      ? `${appUrl.replace(/\/+$/, "")}/envelopes/${encodeURIComponent(row.id)}`
      : `/envelopes/${encodeURIComponent(row.id)}`,
  ]);
}

const CSV_BATCH_SIZE = 500;

/**
 * Every envelope the filters match, as CSV, read in batches so a long
 * history never has to sit in memory at once. Which envelopes, and in what
 * order, is settled before the first byte is sent, so a database that
 * cannot be reached is an error response rather than a cut-off file.
 */
export async function openEnvelopeReportCsv(
  userId: string,
  input: Partial<EnvelopeReportFilters>,
  {
    appUrl = null,
    database = getDb(),
    now = Math.floor(Date.now() / 1000),
  }: { appUrl?: string | null; database?: DbExecutor; now?: number } = {},
): Promise<{ rowCount: number; stream: ReadableStream<Uint8Array> }> {
  const filters = envelopeReportFiltersSchema.parse(input);
  const encoder = new TextEncoder();
  const where = buildWhere(userId, filters, now, { withStatus: true });
  const ids = (
    await queryMany<{ id: string }>(
      database,
      `
        SELECT e.id
        FROM envelopes e
        WHERE ${where.clauses.join(" AND ")}
        ORDER BY ${buildOrderBy(filters)}
      `,
      where.values,
    )
  ).map((row) => row.id);
  let headerSent = false;
  let cursor = 0;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!headerSent) {
          headerSent = true;
          controller.enqueue(
            encoder.encode(
              `${CSV_BYTE_ORDER_MARK}${csvLine(REPORT_CSV_COLUMNS)}`,
            ),
          );
          return;
        }

        if (cursor >= ids.length) {
          controller.close();
          return;
        }

        const batch = ids.slice(cursor, cursor + CSV_BATCH_SIZE);

        cursor += batch.length;

        // Read again by id, still scoped to the sender: an envelope deleted
        // since the download began is simply left out.
        const records = await queryMany<ReportRowRecord>(
          database,
          `
            SELECT ${ROW_COLUMNS}
            FROM envelopes e
            ${ROW_JOINS}
            WHERE e.user_id = $1 AND e.id = ANY($2::text[])
          `,
          [userId, batch],
        );
        const byId = new Map(records.map((record) => [record.id, record]));
        let chunk = "";

        for (const id of batch) {
          const record = byId.get(id);

          if (record) {
            chunk += buildReportCsvLine(toReportRow(record, now), appUrl);
          }
        }

        controller.enqueue(encoder.encode(chunk));
      } catch (error) {
        controller.error(error);
      }
    },
  });

  return { rowCount: ids.length, stream };
}

/** The whole CSV as text, for tests and small exports. */
export async function readEnvelopeReportCsv(
  ...args: Parameters<typeof openEnvelopeReportCsv>
): Promise<string> {
  const { stream } = await openEnvelopeReportCsv(...args);
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());

  // Kept as it is: Response.text() would drop the byte order mark.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

export function buildReportFileName(now: number): string {
  return `envelope-status-report-${new Date(now * 1000).toISOString().slice(0, 10)}.csv`;
}
