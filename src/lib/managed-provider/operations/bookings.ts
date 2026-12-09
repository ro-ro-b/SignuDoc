import { listWorkspaceJobs, type JobBoard } from "../../job-handoff/booking.ts";
import type { DbExecutor } from "../../db/connection.ts";
import { TenantError } from "../../dual-tenant/protocol.ts";
import {
  countItem,
  emptySection,
  shortHandle,
  summaryFor,
  type OperationsItem,
  type QueueSection,
} from "./queue.ts";
import type { ScopedClient } from "./scope.ts";

type BoardJob = JobBoard["jobs"][number];

/** Only the quote-handoff state; the site, assignee, quote and amount stay out. */
export type BookingState = Pick<
  BoardJob,
  | "approvalEnvelopeId"
  | "date"
  | "dispatchedAt"
  | "invoiceRaisedAt"
  | "needsApprovalReview"
>;

const DAY_MS = 24 * 60 * 60 * 1000;

function dayStart(date: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const at = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isFinite(at) ? at : null;
}

export function bookingItem(
  client: Pick<ScopedClient, "workspaceId" | "name">,
  job: BookingState,
  now: number,
): OperationsItem | null {
  const visit = dayStart(job.date);
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  let stage: string;
  let urgency: OperationsItem["urgency"];
  let next: string;
  if (job.needsApprovalReview) {
    stage = "Booking needs an approval review";
    urgency = "attention";
    next = "Review the booking against the current signed approval";
  } else if (!job.dispatchedAt && visit !== null && visit < today) {
    stage = "Visit date passed without a recorded dispatch";
    urgency = "attention";
    next = "Record the dispatch or rebook the visit";
  } else if (
    !job.dispatchedAt &&
    visit !== null &&
    visit <= today + 2 * DAY_MS
  ) {
    stage = "Dispatch not yet recorded";
    urgency = "action";
    next = "Record the dispatch for the booked visit";
  } else if (
    job.dispatchedAt &&
    !job.invoiceRaisedAt &&
    visit !== null &&
    visit < today
  ) {
    stage = "Visit done, invoice not raised";
    urgency = "action";
    next = "Raise the internal invoice from the signed amount";
  } else {
    return null;
  }
  return {
    key: `booking:${client.workspaceId}:${job.approvalEnvelopeId}`,
    kind: "booking",
    clientWorkspaceId: client.workspaceId,
    clientName: client.name,
    label: "Booking from a signed quote",
    handle: shortHandle(job.approvalEnvelopeId),
    stage,
    urgency,
    next: { party: "client_owner", label: next },
    dualWrite: null,
    safeStep: null,
    evidence: [],
    deadline:
      visit === null
        ? null
        : { at: visit, label: "Visit date", dateOnly: true },
    handoff: {
      path: `/workspace/jobs/${encodeURIComponent(job.approvalEnvelopeId)}`,
      label: "Job card in the client workspace",
    },
    since: job.dispatchedAt ?? null,
  };
}

/**
 * Booking items for one scoped client, from the existing job board. The
 * caller verifies the client in this snapshot before the board is read.
 */
export async function readClientBookingQueue(
  db: DbExecutor,
  client: ScopedClient,
  now: number,
): Promise<QueueSection> {
  const section = emptySection();
  const summary = summaryFor(section.summaries, client.workspaceId);
  let board: JobBoard;
  try {
    board = await listWorkspaceJobs(db, client.workspaceId);
  } catch (error) {
    if (error instanceof TenantError && error.code === "not_ready") {
      section.unavailable.push({
        clientWorkspaceId: client.workspaceId,
        reason: "Job cards are not available on this installation yet.",
      });
      return section;
    }
    throw error;
  }
  if (board.truncated) summary.notExamined += 1;
  for (const job of board.jobs) {
    const item = bookingItem(
      client,
      {
        approvalEnvelopeId: job.approvalEnvelopeId,
        date: job.date,
        dispatchedAt: job.dispatchedAt,
        invoiceRaisedAt: job.invoiceRaisedAt,
        needsApprovalReview: job.needsApprovalReview,
      },
      now,
    );
    if (item) countItem(section, item);
    else if (!job.invoiceRaisedAt) summary.onTrack += 1;
  }
  return section;
}
