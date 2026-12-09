"use client";

import Link from "next/link";
import {
  ArrowLeft,
  CalendarDays,
  ChevronRight,
  ShieldCheck,
} from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDueOn } from "@/lib/dual-contracts/due";
import type { JobBoard, JobBooking, JobCard } from "@/lib/job-handoff/booking";
import type { ApprovedJobQuoteEvidence } from "@/lib/job-handoff/evidence";
import {
  EmptyState,
  formatDateTime,
  PanelSkeleton,
  postWorkspace,
  RefreshButton,
  useConsoleData,
  useMainnetSigning,
} from "./workspace-ui";

const API = "/api/workspace/jobs";
const jobPath = (id: string) => `/workspace/jobs/${encodeURIComponent(id)}`;
const agreementPath = (id: string) =>
  `/workspace/agreements/${encodeURIComponent(id)}`;

function jobBoardFrom(payload: unknown) {
  return typeof payload === "object" &&
    payload !== null &&
    "jobs" in payload &&
    Array.isArray(payload.jobs)
    ? (payload as JobBoard)
    : null;
}

function jobCardFrom(payload: unknown) {
  return typeof payload === "object" &&
    payload !== null &&
    "evidence" in payload
    ? (payload as JobCard)
    : null;
}

function JobLoadError({
  message,
  retry,
}: {
  message: string;
  retry: () => void;
}) {
  return (
    <section className="panel space-y-3 p-5 sm:p-6" role="alert">
      <h2 className="font-bold text-(--fg)">Jobs could not be read</h2>
      <p className="text-sm text-(--secondary)">{message}</p>
      <Button variant="outline" onClick={retry}>
        Try again
      </Button>
    </section>
  );
}

function VisitSlot({ date, time }: Pick<JobBooking, "date" | "time">) {
  return (
    <span>
      {formatDueOn(date)}
      {time ? ` · ${time} local time` : ""}
    </span>
  );
}

export function WorkspaceJobBoard() {
  const { state, refresh } = useConsoleData("jobs", jobBoardFrom, API);

  return (
    <div className="max-w-5xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-3xl font-extrabold tracking-tight text-(--fg)">
            Dispatch and invoices
          </h1>
          <p className="max-w-xl text-sm text-(--secondary)">
            Open a job to check current approval on Dual before booking,
            dispatch or invoicing.
          </p>
        </div>
        <Link className="btn-quiet" href="/workspace/agreements">
          Browse agreements
        </Link>
      </header>
      {state.status === "loading" && (
        <section
          className="panel p-5"
          aria-label="Loading jobs"
          aria-busy="true"
        >
          <PanelSkeleton />
        </section>
      )}
      {state.status === "error" && (
        <JobLoadError message={state.message} retry={refresh} />
      )}
      {state.status === "ready" &&
        (state.data.jobs.length ? (
          <section className="panel overflow-hidden">
            <h2 className="px-5 py-4 text-base font-bold text-(--fg)">
              Saved job activity
            </h2>
            <ul className="divide-y divide-(--border) border-t border-(--border)">
              {state.data.jobs.map((job) => (
                <li key={job.approvalEnvelopeId}>
                  <Link
                    className="flex flex-wrap items-center gap-x-5 gap-y-2 px-5 py-4 hover:bg-(--surface) focus-visible:outline-offset-[-3px]"
                    href={jobPath(job.approvalEnvelopeId)}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm font-bold text-(--fg)">
                        {job.quoteId} · {job.revision}
                      </p>
                      <p className="break-words text-sm text-(--secondary)">
                        {job.site} · {job.assignee}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-(--secondary)">
                      <span
                        className={
                          job.needsApprovalReview
                            ? "pill pill-warning"
                            : "pill pill-neutral"
                        }
                      >
                        {job.needsApprovalReview
                          ? "Review required"
                          : job.invoiceRaisedAt
                            ? "Saved invoice record"
                            : job.dispatchedAt
                              ? "Saved dispatch record"
                              : "Saved booking"}
                      </span>
                      <VisitSlot date={job.date} time={job.time} />
                      <ChevronRight aria-hidden="true" className="size-4" />
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
            {state.data.truncated && (
              <p className="px-5 py-4 text-sm text-(--secondary)">
                Showing the 50 most recently booked jobs.
              </p>
            )}
          </section>
        ) : (
          <EmptyState
            title="No booked jobs"
            body="Open a signed quote in Agreements and choose Open job card to review and book it."
            action={
              <Link className="btn-quiet" href="/workspace/agreements">
                Open Agreements
              </Link>
            }
          />
        ))}
    </div>
  );
}

function ApprovalPanel({ evidence }: { evidence: ApprovedJobQuoteEvidence }) {
  return (
    <section
      className="panel space-y-4 p-5 sm:p-6"
      aria-labelledby="job-approval"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="font-bold text-(--fg)" id="job-approval">
            Approved quote
          </h2>
          <p className="text-sm text-(--secondary)">
            {evidence.revision} · {evidence.receipt.businessRef}
          </p>
        </div>
        <dl>
          <dt className="text-xs font-semibold text-(--secondary)">
            Quote total
          </dt>
          <dd className="text-2xl font-extrabold tracking-tight text-(--fg)">
            {evidence.total}
          </dd>
        </dl>
      </div>
      <p className="flex items-center gap-2 text-sm text-(--secondary)">
        <ShieldCheck
          aria-hidden="true"
          className="size-4 shrink-0 text-(--success)"
        />
        Verified on Dual · {formatDateTime(evidence.receipt.checkedAt)}
      </p>
      <div className="flex flex-wrap gap-2">
        <a className="btn-quiet" href={evidence.receipt.signedPdfPath}>
          Signed PDF
        </a>
        {evidence.receipt.holderReceiptPath && (
          <a className="btn-quiet" href={evidence.receipt.holderReceiptPath}>
            Approval receipt
          </a>
        )}
        <Link className="btn-quiet" href={evidence.receipt.verificationPath}>
          Open verifier
        </Link>
      </div>
      <details className="space-y-2 border-t border-(--border) pt-4">
        <summary className="cursor-pointer text-sm font-bold text-(--fg)">
          Approved scope and terms
        </summary>
        {evidence.scope.map((entry) => (
          <details
            key={entry.envelopeId}
            className="well p-3"
            open={entry.envelopeId === evidence.currentEnvelopeId}
          >
            <summary className="cursor-pointer text-sm font-semibold text-(--fg)">
              {entry.revision} · {entry.businessRef}
            </summary>
            <div className="mt-3 space-y-3">
              {entry.pages.map(({ page, text }) => (
                <div key={page} className="space-y-1">
                  <p className="text-xs font-semibold text-(--secondary)">
                    Page {page}
                  </p>
                  <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-(--fg)">
                    {text}
                  </p>
                </div>
              ))}
              {entry.envelopeId !== evidence.currentEnvelopeId && (
                <a className="btn-quiet" href={entry.receipt.signedPdfPath}>
                  Signed {entry.revision.toLowerCase()} PDF
                </a>
              )}
            </div>
          </details>
        ))}
      </details>
    </section>
  );
}

type JobAction = "book" | "dispatch" | "raise_invoice";
type InvoiceFormat = "pdf" | "csv";

function BookingForm({
  prior,
  busy,
  onBook,
}: {
  prior: JobBooking | null;
  busy: boolean;
  onBook: (visit: Record<string, unknown>) => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onBook(Object.fromEntries(new FormData(event.currentTarget)));
  }

  return (
    <form className="panel space-y-4 p-5 sm:p-6" onSubmit={submit}>
      <div className="space-y-1">
        <h2 className="font-bold text-(--fg)">
          {prior ? "Review and rebook" : "Book this job"}
        </h2>
        {prior && (
          <p className="text-sm text-(--secondary)">
            Review the new approved terms and confirm the visit details.
          </p>
        )}
      </div>
      <fieldset className="grid gap-3 sm:grid-cols-2" disabled={busy}>
        <label className="space-y-1 text-sm font-semibold text-(--secondary)">
          <span>Visit date</span>
          <Input name="date" type="date" defaultValue={prior?.date} required />
        </label>
        <label className="space-y-1 text-sm font-semibold text-(--secondary)">
          <span>Local start time (optional)</span>
          <Input name="time" type="time" defaultValue={prior?.time ?? ""} />
        </label>
        <label className="space-y-1 text-sm font-semibold text-(--secondary)">
          <span>Job site</span>
          <Input
            name="site"
            defaultValue={prior?.site}
            maxLength={240}
            required
          />
        </label>
        <label className="space-y-1 text-sm font-semibold text-(--secondary)">
          <span>Crew or assignee</span>
          <Input
            name="assignee"
            defaultValue={prior?.assignee}
            maxLength={120}
            required
          />
        </label>
      </fieldset>
      <Button type="submit" disabled={busy}>
        {prior ? "Confirm booking for this revision" : "Confirm booking"}
      </Button>
    </form>
  );
}

function Handoff({
  booking,
  current,
  canManage,
  busy,
  act,
  download,
}: {
  booking: JobBooking;
  current: boolean;
  canManage: boolean;
  busy: boolean;
  act: (action: JobAction) => void;
  download: (format: InvoiceFormat) => void;
}) {
  const mainnet = useMainnetSigning();
  const sandbox = booking.invoiceTest ?? !mainnet;

  return (
    <section className="panel space-y-4 p-5 sm:p-6" aria-labelledby="saved-job">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2
            className="flex items-center gap-2 font-bold text-(--fg)"
            id="saved-job"
          >
            <CalendarDays aria-hidden="true" className="size-4" />
            {current ? "Booking" : "Saved booking"}
          </h2>
          <p className="text-sm text-(--secondary)">
            {booking.revision} · {booking.receipt.businessRef}
          </p>
        </div>
        <span className={current ? "pill pill-success" : "pill pill-warning"}>
          {current ? "Approval checked" : "Review required"}
        </span>
      </div>
      <dl className="grid gap-3 text-sm sm:grid-cols-3">
        <div>
          <dt className="font-semibold text-(--secondary)">Visit</dt>
          <dd>
            <VisitSlot date={booking.date} time={booking.time} />
          </dd>
        </div>
        <div>
          <dt className="font-semibold text-(--secondary)">Job site</dt>
          <dd className="break-words">{booking.site}</dd>
        </div>
        <div>
          <dt className="font-semibold text-(--secondary)">Crew or assignee</dt>
          <dd className="break-words">{booking.assignee}</dd>
        </div>
      </dl>
      <div className="grid gap-4 border-t border-(--border) pt-4 sm:grid-cols-2">
        <div className="space-y-2">
          <h3 className="text-sm font-bold text-(--fg)">Dispatch</h3>
          {booking.dispatchedAt ? (
            <p className="text-sm text-(--secondary)">
              {current ? "Dispatch authorised" : "Previously authorised"} ·{" "}
              {formatDateTime(booking.dispatchedAt)}
            </p>
          ) : current && canManage ? (
            <>
              <p className="text-sm text-(--secondary)">
                Authorise the crew handoff for these signed terms.
              </p>
              <Button
                disabled={busy}
                onClick={() => act("dispatch")}
                variant="outline"
              >
                Authorise dispatch
              </Button>
            </>
          ) : (
            <p className="text-sm text-(--secondary)">
              {current ? "Awaiting dispatch authorisation" : "Dispatch held"}
            </p>
          )}
        </div>
        <div className="space-y-2">
          <h3 className="text-sm font-bold text-(--fg)">Internal invoice</h3>
          {sandbox && (
            <p className="text-sm font-semibold text-(--secondary)">
              Sandbox demonstration · No payment due
            </p>
          )}
          {booking.invoiceRaisedAt ? (
            <>
              <p className="text-sm text-(--secondary)">
                {current ? "Raised" : "Previously raised"} ·{" "}
                {formatDateTime(booking.invoiceRaisedAt)}
              </p>
              {booking.invoiceId && (
                <p className="break-all font-mono text-sm text-(--fg)">
                  <span className="sr-only">Invoice reference </span>
                  {booking.invoiceId}
                </p>
              )}
              <p className="text-sm text-(--fg)">
                Quoted total <strong>{booking.total}</strong>
              </p>
              <p className="text-sm text-(--secondary)">
                Source {booking.receipt.businessRef} · {booking.revision}
              </p>
              {current && canManage && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    disabled={busy}
                    variant="outline"
                    onClick={() => download("pdf")}
                  >
                    Download invoice PDF
                  </Button>
                  <Button
                    disabled={busy}
                    variant="outline"
                    onClick={() => download("csv")}
                  >
                    Export CSV
                  </Button>
                </div>
              )}
              <a className="btn-quiet" href={booking.receipt.signedPdfPath}>
                Signed source PDF
              </a>
            </>
          ) : current && canManage ? (
            <>
              <p className="text-sm text-(--secondary)">
                Record the approved total and signed receipt for billing review.
              </p>
              <Button
                disabled={busy}
                onClick={() => act("raise_invoice")}
                variant="outline"
              >
                Raise internal invoice
              </Button>
            </>
          ) : (
            <p className="text-sm text-(--secondary)">
              {current ? "Awaiting internal invoice" : "Invoicing held"}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

const success: Record<JobAction, string> = {
  book: "Booking saved.",
  dispatch: "Dispatch authorised for this signed revision.",
  raise_invoice: "Internal invoice raised for this signed revision.",
};

export function WorkspaceJobCard({ id }: { id: string }) {
  const path = `${API}/${encodeURIComponent(id)}`;
  const { state, refresh, replace } = useConsoleData("job", jobCardFrom, path);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [message, setMessage] = useState<{
    text: string;
    error: boolean;
  } | null>(null);
  const view = state.status === "ready" ? state.data : null;
  const evidence = view?.evidence;
  const waiting = busy || (state.status === "ready" && state.refreshing);
  const approved = evidence?.status === "current_approved";
  const held = evidence && !approved ? evidence : null;
  const booking = view?.booking ?? null;
  const visibleBooking =
    approved || booking?.approvalEnvelopeId === id ? booking : null;
  const priorBookings =
    view?.priorBookings.filter(
      (prior) => approved || prior.approvalEnvelopeId === id,
    ) ?? [];

  async function download(format: InvoiceFormat) {
    if (
      inFlight.current ||
      waiting ||
      !approved ||
      !view?.canManage ||
      !booking?.invoiceRaisedAt ||
      view.bookingNeedsReview
    )
      return;
    inFlight.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(`${path}/invoice?format=${format}`, {
        cache: "no-store",
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        throw new Error(
          failure?.error ??
            "The internal invoice could not be downloaded. Recheck approval.",
        );
      }
      const objectUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = `${booking.invoiceId ?? `${booking.receipt.businessRef}-internal-invoice`}.${format}`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
    } catch (error) {
      setMessage({
        text:
          error instanceof Error
            ? error.message
            : "The internal invoice could not be downloaded.",
        error: true,
      });
      refresh();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function act(action: JobAction, visit: Record<string, unknown> = {}) {
    if (inFlight.current || waiting || !view?.canManage || !approved) return;
    inFlight.current = true;
    setBusy(true);
    setMessage(null);
    const result = await postWorkspace<{ booking: JobBooking }>(path, {
      ...visit,
      action,
      confirm: true,
      approvalFingerprint: evidence.approvalFingerprint,
    });
    if (result.ok && result.data?.booking) {
      replace({
        ...view,
        booking: result.data.booking,
        priorBookings:
          view.booking && view.booking.id !== result.data.booking.id
            ? [view.booking, ...view.priorBookings]
            : view.priorBookings,
        bookingNeedsReview: false,
      });
      setMessage({ text: success[action], error: false });
    } else {
      setMessage({
        text:
          result.status === 0
            ? "The connection dropped before the result could be confirmed. Check the saved job to see whether the action was recorded."
            : (result.data?.error ??
              "The result could not be confirmed. Recheck approval and the saved job."),
        error: true,
      });
    }
    refresh();
    inFlight.current = false;
    setBusy(false);
  }

  return (
    <div className="max-w-5xl space-y-5">
      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Link className="btn-quiet" href="/workspace/jobs">
            <ArrowLeft aria-hidden="true" className="size-4" /> Dispatch and
            invoices
          </Link>
          <Link className="btn-quiet" href={agreementPath(id)}>
            Agreement details
          </Link>
        </div>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h1 className="text-3xl font-extrabold tracking-tight text-(--fg)">
            {evidence?.quoteId ? `${evidence.quoteId} job card` : "Job card"}
          </h1>
          {view && (
            <RefreshButton
              busy={waiting}
              label="Recheck approval"
              onRefresh={refresh}
            />
          )}
        </div>
      </header>
      {message && (
        <p
          className={
            message.error
              ? "text-sm text-(--danger)"
              : "text-sm text-(--success)"
          }
          role={message.error ? "alert" : "status"}
        >
          {message.text}
        </p>
      )}
      {state.status === "loading" && (
        <section className="panel space-y-4 p-5" aria-busy="true">
          <p className="text-sm text-(--secondary)" role="status">
            Checking quote approval…
          </p>
          <PanelSkeleton />
        </section>
      )}
      {state.status === "error" && (
        <JobLoadError message={state.message} retry={refresh} />
      )}
      {held && (
        <section
          className="panel space-y-3 p-5 sm:p-6"
          aria-labelledby="approval-review"
        >
          <h2 className="font-bold text-(--fg)" id="approval-review">
            Dispatch and invoicing held
          </h2>
          <p className="text-sm text-(--secondary)" role="status">
            {held.reason}
          </p>
          {held.status === "superseded" &&
            held.reviewEnvelopeId &&
            held.reviewEnvelopeId !== id && (
              <Link className="btn-quiet" href={jobPath(held.reviewEnvelopeId)}>
                Open latest approved amendment
              </Link>
            )}
          {held.status !== "superseded" &&
            held.reviewEnvelopeId &&
            held.reviewEnvelopeId !== id && (
              <Link
                className="btn-quiet"
                href={agreementPath(held.reviewEnvelopeId)}
              >
                Review related agreement
              </Link>
            )}
          {held.status === "branched" && (
            <Link
              className="btn-quiet"
              href={`${agreementPath(id)}#quote-versions`}
            >
              Review quote versions
            </Link>
          )}
        </section>
      )}
      {approved && <ApprovalPanel evidence={evidence} />}
      {approved && view && !view.canManage && (
        <p className="text-sm text-(--secondary)">
          The workspace owner can book this job, authorise dispatch and raise an
          internal invoice.
        </p>
      )}
      {view && visibleBooking && (
        <Handoff
          booking={visibleBooking}
          current={approved && !view.bookingNeedsReview}
          canManage={view.canManage}
          busy={waiting}
          act={(action) => void act(action)}
          download={(format) => void download(format)}
        />
      )}
      {priorBookings.length > 0 && (
        <details className="panel space-y-3 p-5 sm:p-6">
          <summary className="cursor-pointer font-bold text-(--fg)">
            Previous bookings
          </summary>
          <ul className="space-y-3">
            {priorBookings.map((prior) => (
              <li className="well space-y-2 p-3 text-sm" key={prior.id}>
                <p className="font-semibold text-(--fg)">
                  {prior.revision} · {prior.receipt.businessRef} · {prior.total}
                </p>
                <p className="text-(--secondary)">
                  <VisitSlot date={prior.date} time={prior.time} /> ·{" "}
                  {prior.site} · {prior.assignee}
                </p>
                {prior.invoiceRaisedAt && (
                  <p className="text-(--secondary)">
                    Internal invoice raised for this revision
                  </p>
                )}
                <a className="btn-quiet" href={prior.receipt.signedPdfPath}>
                  Signed source PDF
                </a>
              </li>
            ))}
          </ul>
        </details>
      )}
      {view?.canManage && approved && (!booking || view.bookingNeedsReview) && (
        <BookingForm
          key={evidence.approvalFingerprint}
          prior={booking}
          busy={waiting}
          onBook={(visit) => void act("book", visit)}
        />
      )}
    </div>
  );
}
