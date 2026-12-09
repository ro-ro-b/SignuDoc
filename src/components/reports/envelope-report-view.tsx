import { DownloadIcon, FileSearchIcon, PlusIcon } from "lucide-react";
import Form from "next/form";
import Link from "next/link";

import { ShellButton } from "@/components/shared/form-shell";
import { PageHeader } from "@/components/shared/page-header";
import { StatusPanel } from "@/components/shared/status-panel";
import { cn } from "@/lib/cn";
import {
  buildReportQueryString,
  hasActiveReportFilters,
  REPORT_DEADLINE_LABELS,
  REPORT_PAGE_SIZES,
  REPORT_STATUS_LABELS,
  reportDeadlineFilters,
  reportStatusFilters,
  type EnvelopeReport,
  type EnvelopeReportFilters,
  type EnvelopeReportRow,
  type ReportState,
} from "@/lib/envelope-report";
import { AutoSubmitSelect } from "./auto-submit-select";

// The sender's envelope status report. Rendered on the server from the
// query string, so every view of it is a link that can be kept or shared
// with the sender's own browser, and works without JavaScript.

const REPORT_PATH = "/reports";
const CSV_PATH = "/api/reports/envelopes";

const STATE_PILLS: Record<ReportState, string> = {
  completed: "pill-success",
  declined: "pill-danger",
  draft: "pill-neutral",
  expired: "pill-danger",
  voided: "pill-neutral",
  waiting: "pill-accent",
};

const dateFormatter = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  year: "numeric",
});

function formatDate(timestamp: number | null | undefined): string {
  return typeof timestamp === "number"
    ? dateFormatter.format(new Date(timestamp * 1000))
    : "—";
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
}

type EnvelopeReportViewProps = {
  failed?: boolean;
  filters: EnvelopeReportFilters;
  report: EnvelopeReport | null;
};

export function EnvelopeReportView({
  failed = false,
  filters,
  report,
}: EnvelopeReportViewProps) {
  const csvQuery = buildReportQueryString(filters, {
    page: 1,
    pageSize: REPORT_PAGE_SIZES[0],
  });
  const canDownload = Boolean(report && report.matchingCount > 0);

  return (
    <div className="space-y-5">
      <PageHeader
        action={
          <div className="flex flex-wrap gap-2.5">
            <ShellButton href="/dashboard" variant="secondary">
              Documents
            </ShellButton>
            {canDownload ? (
              <a
                className="inline-flex min-h-12 items-center justify-center gap-2 rounded-[0.875rem] bg-(--accent) px-5.5 text-[0.9375rem] font-bold text-white transition hover:bg-(--accent-hover)"
                download
                href={`${CSV_PATH}${csvQuery}`}
              >
                <DownloadIcon aria-hidden="true" className="size-4" />
                Download CSV
                <span className="sr-only">
                  {" "}
                  of {plural(report!.matchingCount, "envelope")}
                </span>
              </a>
            ) : (
              <ShellButton disabled>
                <DownloadIcon aria-hidden="true" className="size-4" />
                Download CSV
              </ShellButton>
            )}
          </div>
        }
        description="Where every envelope you have sent or drafted stands, who each one is waiting on and when it runs out. The CSV holds every envelope the filters match, not only this page."
        title="Envelope status report"
      />

      {failed || !report ? (
        <StatusPanel
          action={{
            href: `${REPORT_PATH}${buildReportQueryString(filters)}`,
            label: "Try again",
          }}
          description="Your envelopes could not be read just now. Nothing has changed; try again in a moment."
          title="We couldn't load the report"
          tone="error"
        />
      ) : (
        <ReportBody filters={filters} report={report} />
      )}
    </div>
  );
}

function ReportBody({
  filters,
  report,
}: {
  filters: EnvelopeReportFilters;
  report: EnvelopeReport;
}) {
  const filtered = hasActiveReportFilters(filters);
  const firstRow = (report.page - 1) * filters.pageSize + 1;
  const lastRow = firstRow + report.rows.length - 1;

  if (!filtered && report.counts.all === 0) {
    return (
      <section className="panel px-6 py-14 text-center sm:py-20">
        <div className="mx-auto flex max-w-md flex-col items-center gap-4">
          <span className="inline-flex size-12 items-center justify-center rounded-2xl bg-(--accent-soft) text-(--accent)">
            <FileSearchIcon aria-hidden="true" className="size-5" />
          </span>
          <h2 className="text-2xl font-extrabold tracking-[-0.03em] text-(--fg)">
            No envelopes yet
          </h2>
          <p className="text-[0.9375rem] leading-6 text-(--secondary)">
            Once you send or save an envelope, this report shows where it
            stands.
          </p>
          <ShellButton href="/envelopes/new">
            <PlusIcon aria-hidden="true" className="size-[1.125rem]" />
            New envelope
          </ShellButton>
        </div>
      </section>
    );
  }

  return (
    <>
      <nav aria-label="Filter by status" className="panel p-2 sm:p-2.5">
        <ul className="flex flex-wrap gap-1">
          {reportStatusFilters.map((status) => {
            const active = filters.status === status;

            return (
              <li key={status}>
                <Link
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "inline-flex min-h-10 items-center gap-2 rounded-xl px-3.5 text-sm font-semibold transition",
                    active
                      ? "bg-(--accent-soft) text-(--accent-ink)"
                      : "text-(--secondary) hover:bg-(--surface) hover:text-(--fg)",
                  )}
                  href={`${REPORT_PATH}${buildReportQueryString(filters, {
                    page: 1,
                    status,
                  })}`}
                  scroll={false}
                >
                  {REPORT_STATUS_LABELS[status]}
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 text-xs font-bold tabular-nums",
                      active
                        ? "bg-white text-(--accent-ink)"
                        : "bg-(--surface-strong) text-(--secondary)",
                    )}
                  >
                    {report.counts[status].toLocaleString("en-US")}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      <Form
        action={REPORT_PATH}
        aria-label="Filter the report"
        className="panel grid grid-cols-2 gap-3 p-4 sm:gap-4 sm:p-5 md:grid-cols-[1fr_1fr_auto] xl:grid-cols-[1.1fr_1.2fr_1.2fr_auto_auto] xl:items-end"
      >
        {filters.status !== "all" ? (
          <input name="status" type="hidden" value={filters.status} />
        ) : null}
        <label className="grid gap-1.5">
          <span className="text-[0.8125rem] font-semibold text-(--secondary)">
            Deadline
          </span>
          <AutoSubmitSelect
            className="field-input"
            defaultValue={filters.deadline}
            name="deadline"
          >
            {reportDeadlineFilters.map((deadline) => (
              <option key={deadline} value={deadline}>
                {REPORT_DEADLINE_LABELS[deadline]}
              </option>
            ))}
          </AutoSubmitSelect>
        </label>
        <label className="col-span-2 grid gap-1.5 md:col-span-1">
          <span className="text-[0.8125rem] font-semibold text-(--secondary)">
            Waiting on
          </span>
          <input
            autoComplete="off"
            className="field-input"
            defaultValue={filters.recipient}
            maxLength={160}
            name="recipient"
            placeholder="Current signer's name or email"
            type="search"
          />
        </label>
        <label className="col-span-2 grid gap-1.5 md:col-span-1">
          <span className="text-[0.8125rem] font-semibold text-(--secondary)">
            Title contains
          </span>
          <input
            autoComplete="off"
            className="field-input"
            defaultValue={filters.title}
            maxLength={160}
            name="title"
            placeholder="e.g. NDA"
            type="search"
          />
        </label>
        <label className="grid gap-1.5">
          <span className="text-[0.8125rem] font-semibold text-(--secondary)">
            Per page
          </span>
          <AutoSubmitSelect
            className="field-input xl:w-24"
            defaultValue={String(filters.pageSize)}
            name="pageSize"
          >
            {REPORT_PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </AutoSubmitSelect>
        </label>
        <div className="col-span-2 flex items-end gap-2 md:col-span-1">
          <button
            className="inline-flex min-h-12 flex-1 items-center justify-center rounded-[0.875rem] bg-(--accent) px-5 text-[0.9375rem] font-bold text-white transition hover:bg-(--accent-hover) xl:flex-none"
            type="submit"
          >
            Apply
          </button>
          {filtered ? (
            <Link
              className="btn-quiet min-h-12 flex-1 px-4 xl:flex-none"
              href={REPORT_PATH}
            >
              Clear
            </Link>
          ) : null}
        </div>
      </Form>

      <section aria-labelledby="report-results" className="panel p-3 sm:p-5">
        <div className="flex flex-col gap-1 px-2 pb-3 sm:flex-row sm:items-baseline sm:justify-between">
          <h2
            className="text-[0.9375rem] font-extrabold text-(--fg)"
            id="report-results"
          >
            {report.matchingCount === 0
              ? "No envelopes match"
              : `Showing ${firstRow.toLocaleString("en-US")}–${lastRow.toLocaleString("en-US")} of ${plural(report.matchingCount, "envelope")}`}
          </h2>
          <p className="text-[0.8125rem] text-(--tertiary)">
            {report.orderLabel} · times in UTC
          </p>
        </div>

        {report.matchingCount === 0 ? (
          <NoMatches filters={filters} report={report} />
        ) : (
          <>
            <ReportTable rows={report.rows} />
            <ReportCards rows={report.rows} />
            <Pagination filters={filters} report={report} />
          </>
        )}
      </section>
    </>
  );
}

function NoMatches({
  filters,
  report,
}: {
  filters: EnvelopeReportFilters;
  report: EnvelopeReport;
}) {
  const elsewhere = reportStatusFilters.filter(
    (status) =>
      status !== "all" &&
      status !== filters.status &&
      report.counts[status] > 0,
  );

  return (
    <div className="well mx-2 mb-2 px-6 py-10 text-center">
      <div className="mx-auto max-w-md space-y-3">
        <p className="text-lg font-extrabold text-(--fg)">
          No envelopes match these filters
        </p>
        <p className="text-sm leading-6 text-(--secondary)">
          {filters.recipient
            ? "“Waiting on” only matches the signer whose turn it is now, on envelopes that are out for signature. "
            : ""}
          {filters.deadline !== "any"
            ? "Deadlines only apply while an envelope is out for signature. "
            : ""}
          {elsewhere.length > 0
            ? `With the same filters there ${
                elsewhere.length === 1 && report.counts[elsewhere[0]!] === 1
                  ? "is"
                  : "are"
              } ${elsewhere
                .map(
                  (status) =>
                    `${report.counts[status].toLocaleString("en-US")} ${REPORT_STATUS_LABELS[status].toLowerCase()}`,
                )
                .join(", ")}.`
            : "Try a different status, deadline or name."}
        </p>
        <div className="flex justify-center pt-1">
          <ShellButton href={REPORT_PATH} variant="secondary">
            Clear filters
          </ShellButton>
        </div>
      </div>
    </div>
  );
}

function StatePill({ row }: { row: EnvelopeReportRow }) {
  return (
    <span className={cn("pill", STATE_PILLS[row.state])}>{row.stateLabel}</span>
  );
}

function Deadline({ row }: { row: EnvelopeReportRow }) {
  const { deadline } = row;

  if (deadline.kind === "none") {
    return (
      <span className="text-(--tertiary)">
        {row.state === "draft" ? "Set when sent" : "None"}
      </span>
    );
  }

  return (
    <span className="grid">
      <span
        className={cn(
          deadline.kind === "passed"
            ? "font-semibold text-(--danger)"
            : deadline.kind === "soon"
              ? "font-semibold text-(--warning)"
              : deadline.kind === "closed"
                ? "text-(--tertiary)"
                : "text-(--fg)",
        )}
      >
        {formatDate(deadline.at)}
      </span>
      <span className="text-xs text-(--tertiary)">
        {deadline.kind === "passed"
          ? `Passed ${deadline.relative}`
          : deadline.kind === "closed"
            ? "No longer applies"
            : `Due ${deadline.relative}`}
      </span>
    </span>
  );
}

function WaitingOn({ row }: { row: EnvelopeReportRow }) {
  if (row.currentEmail) {
    return (
      <span className="grid min-w-0">
        <span className="truncate font-semibold text-(--fg)">
          {row.currentName}
        </span>
        <span className="truncate text-xs text-(--tertiary)">
          {row.currentEmail}
        </span>
      </span>
    );
  }

  if (row.declinedByEmail) {
    return (
      <span className="grid min-w-0">
        <span className="text-xs text-(--tertiary)">Declined by</span>
        <span className="truncate font-semibold text-(--fg)">
          {row.declinedByName ?? row.declinedByEmail}
        </span>
      </span>
    );
  }

  return <span className="text-(--tertiary)">—</span>;
}

function ReportTable({ rows }: { rows: readonly EnvelopeReportRow[] }) {
  return (
    <div className="hidden overflow-x-auto md:block">
      <table className="w-full min-w-[46rem] border-separate border-spacing-0 text-left text-sm">
        <caption className="sr-only">
          Envelopes matching the filters, one per row
        </caption>
        <thead>
          <tr className="text-[0.75rem] font-bold uppercase tracking-[0.04em] text-(--tertiary)">
            <th className="px-3 pb-2 font-bold" scope="col">
              Envelope
            </th>
            <th className="px-3 pb-2 font-bold" scope="col">
              Status
            </th>
            <th className="px-3 pb-2 font-bold" scope="col">
              Waiting on
            </th>
            <th className="px-3 pb-2 font-bold" scope="col">
              Deadline
            </th>
            <th className="px-3 pb-2 font-bold" scope="col">
              Sent
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              className="group align-top [&>td]:border-t [&>td]:border-(--border)"
              data-report-row={row.id}
              key={row.id}
            >
              <td className="max-w-[18rem] px-3 py-3">
                <Link
                  className="block truncate font-bold text-(--fg) underline-offset-4 hover:text-(--accent-ink) hover:underline"
                  href={`/envelopes/${row.id}`}
                >
                  {row.title}
                </Link>
                <span className="text-xs text-(--tertiary)">
                  Created {formatDate(row.createdAt)}
                </span>
              </td>
              <td className="px-3 py-3">
                <span className="grid justify-items-start gap-1">
                  <StatePill row={row} />
                  <span className="text-xs text-(--secondary)">
                    {row.progressLabel}
                  </span>
                </span>
              </td>
              <td className="max-w-[15rem] px-3 py-3">
                <WaitingOn row={row} />
              </td>
              <td className="px-3 py-3">
                <Deadline row={row} />
              </td>
              <td className="whitespace-nowrap px-3 py-3 text-(--secondary)">
                {formatDate(row.sentAt)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ReportCards({ rows }: { rows: readonly EnvelopeReportRow[] }) {
  return (
    <ul className="space-y-2.5 md:hidden">
      {rows.map((row) => (
        <li className="well p-4" key={row.id}>
          <div className="flex items-start justify-between gap-3">
            <Link
              className="min-w-0 font-bold text-(--fg) underline-offset-4 hover:underline"
              href={`/envelopes/${row.id}`}
            >
              <span className="line-clamp-2">{row.title}</span>
            </Link>
            <StatePill row={row} />
          </div>
          <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2.5 text-sm">
            <div className="col-span-2 min-w-0">
              <dt className="text-xs font-semibold text-(--tertiary)">
                {row.currentEmail ? "Waiting on" : "Progress"}
              </dt>
              <dd className="min-w-0">
                {row.currentEmail ? (
                  <WaitingOn row={row} />
                ) : (
                  <span className="text-(--secondary)">
                    {row.progressLabel}
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-semibold text-(--tertiary)">
                Deadline
              </dt>
              <dd>
                <Deadline row={row} />
              </dd>
            </div>
            <div>
              <dt className="text-xs font-semibold text-(--tertiary)">Sent</dt>
              <dd className="text-(--secondary)">{formatDate(row.sentAt)}</dd>
            </div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

function Pagination({
  filters,
  report,
}: {
  filters: EnvelopeReportFilters;
  report: EnvelopeReport;
}) {
  if (report.pageCount <= 1) {
    return null;
  }

  const previous =
    report.page > 1
      ? `${REPORT_PATH}${buildReportQueryString(filters, { page: report.page - 1 })}`
      : null;
  const next =
    report.page < report.pageCount
      ? `${REPORT_PATH}${buildReportQueryString(filters, { page: report.page + 1 })}`
      : null;

  return (
    <nav
      aria-label="Report pages"
      className="flex items-center justify-between gap-3 px-2 pt-4"
    >
      {previous ? (
        <Link className="btn-quiet min-h-11 px-4" href={previous} rel="prev">
          ← Previous
        </Link>
      ) : (
        <span aria-disabled="true" className="btn-quiet min-h-11 px-4">
          ← Previous
        </span>
      )}
      <p className="text-[0.8125rem] font-semibold text-(--secondary)">
        Page {report.page.toLocaleString("en-US")} of{" "}
        {report.pageCount.toLocaleString("en-US")}
      </p>
      {next ? (
        <Link className="btn-quiet min-h-11 px-4" href={next} rel="next">
          Next →
        </Link>
      ) : (
        <span aria-disabled="true" className="btn-quiet min-h-11 px-4">
          Next →
        </span>
      )}
    </nav>
  );
}
