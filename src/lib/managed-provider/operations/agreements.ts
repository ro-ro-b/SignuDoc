import { queryMany, type DbExecutor } from "../../db/connection.ts";
import {
  latestWrite,
  readWorkspaceTenantWrites,
  type TenantWrite,
} from "../../dual-tenant/store.ts";
import { readAgreementProgress } from "../../workspace-progress/agreements-read.ts";
import type { ProgressRecord } from "../../workspace-progress/types.ts";
import type { ProviderNetwork } from "./access.ts";
import {
  countItem,
  DEADLINE_WATCH_MS,
  emptySection,
  PER_CLIENT_LIMIT,
  safeStepFor,
  shortHandle,
  summaryFor,
  type DualWriteState,
  type NextParty,
  type OperationsItem,
  type QueueSection,
} from "./queue.ts";
import { PROVIDER_SCOPE_CTE, scopeParams, type ScopedClient } from "./scope.ts";

type Candidate = {
  id: string;
  workspaceId: string;
  status: string;
  expiresAt: number | null;
  createdAt: number | null;
  /** Unix seconds of the envelope's last change. */
  updatedAt: number | null;
  total: number;
};

/** An automatic step that has not moved for this long needs a person. */
export const AUTOMATIC_STEP_STALE_MS = 24 * 60 * 60 * 1000;

const TERMINAL_LOOKBACK_SECONDS = 90 * 24 * 60 * 60;

/**
 * Agreements that may need someone: sent and in signing (or expired within
 * the lookback, when closure may be outstanding), drafts already started on
 * Dual or held in a bulk send, completions not yet released, and recent
 * declines or withdrawals. Past and near signing deadlines are examined first.
 * Plain drafts that never reached Dual are the client's own work in progress.
 */
async function readCandidates(
  db: DbExecutor,
  network: ProviderNetwork,
  clients: readonly ScopedClient[],
  nowSeconds: number,
): Promise<Candidate[]> {
  return queryMany<Candidate>(
    db,
    `WITH ${PROVIDER_SCOPE_CTE},
     candidates AS (
       SELECT e.id, e.workspace_id, e.status, e.expires_at, e.created_at, e.updated_at,
              row_number() OVER (
                PARTITION BY e.workspace_id
                ORDER BY (e.status = 'sent' AND e.expires_at IS NOT NULL
                          AND e.expires_at <= $6::bigint) DESC,
                         e.expires_at ASC NULLS LAST, e.updated_at DESC, e.id
              ) AS rank,
              count(*) OVER (PARTITION BY e.workspace_id) AS total
       FROM provider_scope s
       JOIN public.envelopes e ON e.workspace_id = s.workspace_id
       LEFT JOIN public.dual_tenant_agreements a
         ON a.envelope_id = e.id AND a.workspace_id = e.workspace_id
       WHERE (e.status = 'sent' AND (e.expires_at IS NULL OR e.expires_at >= $4::bigint))
          OR (e.status = 'draft' AND (a.envelope_id IS NOT NULL OR EXISTS (
                SELECT 1 FROM public.dual_bulk_rows r
                JOIN public.dual_bulk_batches b ON b.id = r.batch_id
                WHERE r.envelope_id = e.id AND b.workspace_id = e.workspace_id
                  AND b.cancel_requested_at IS NULL
                  AND r.state IN ('draft_ready', 'record_pending', 'issued', 'send_intent', 'held'))))
          OR (e.status = 'completed' AND a.envelope_id IS NOT NULL
              AND (a.completion_released_at IS NULL OR a.registration IS NULL))
          OR (e.status IN ('declined', 'voided') AND a.envelope_id IS NOT NULL
              AND e.updated_at >= $4::bigint)
     )
     SELECT id, workspace_id AS "workspaceId", status, expires_at AS "expiresAt",
            created_at AS "createdAt", updated_at AS "updatedAt", total::int AS total
     FROM candidates WHERE rank <= $5
     ORDER BY workspace_id, rank`,
    [
      ...scopeParams({ network, clients }),
      nowSeconds - TERMINAL_LOOKBACK_SECONDS,
      PER_CLIENT_LIMIT,
      nowSeconds + DEADLINE_WATCH_MS / 1000,
    ],
  );
}

function partyOf(who: NonNullable<ProgressRecord["next"]>["who"]): NextParty {
  return who === "workspace"
    ? "client_owner"
    : who === "others"
      ? "client_participants"
      : "signudoc";
}

/**
 * The state of the agreement's unconfirmed Dual writes, from the attempt that
 * stands for each step. An uncertain write outranks a failed one, because it
 * has to be reconciled before anything else can be decided.
 */
export function agreementDualWrite(
  writes: readonly TenantWrite[],
): { state: DualWriteState; detail: string } | null {
  let failed = false;
  let pending = false;
  for (const step of new Set(writes.map((write) => write.step))) {
    const write = latestWrite(writes, step);
    if (!write || write.settled === "confirmed") continue;
    if (write.settled === "not_applied" || write.dispatch === "rejected")
      failed = true;
    else if (write.dispatch === "uncertain" || write.dispatch === "intent")
      return {
        state: "uncertain",
        detail:
          "A saved agreement write may or may not have reached Dual. Its outcome is unknown until it is read back by its action number.",
      };
    else if (write.dispatch === "accepted") pending = true;
  }
  if (failed)
    return {
      state: "failed",
      detail:
        "Dual did not apply the latest attempt at an agreement step, so that step made no change on Dual.",
    };
  if (pending)
    return {
      state: "pending",
      detail:
        "Dual accepted a saved agreement write. The exact readback has not confirmed it yet.",
    };
  return null;
}

export function agreementItem(
  client: Pick<ScopedClient, "workspaceId" | "name">,
  candidate: Pick<Candidate, "id" | "status" | "expiresAt" | "createdAt"> & {
    updatedAt?: number | null;
  },
  record: ProgressRecord,
  writes: readonly TenantWrite[],
  now: number,
): OperationsItem | null {
  const attention = record.steps.some((step) => step.state === "attention");
  const dualWrite = agreementDualWrite(writes);
  const deadlineAt =
    candidate.status === "sent" && candidate.expiresAt !== null
      ? candidate.expiresAt * 1000
      : null;
  const overdue = deadlineAt !== null && deadlineAt <= now;
  let next: OperationsItem["next"] = record.next
    ? { party: partyOf(record.next.who), label: record.next.label }
    : null;
  // An unresolved Dual write takes precedence over the usual signing turn.
  if (dualWrite?.state === "uncertain")
    next = { party: "client_owner", label: "Check the saved write on Dual" };
  else if (dualWrite?.state === "failed")
    next = {
      party: "client_owner",
      label: "Review why the Dual write was not applied",
    };
  else if (!next && overdue && record.stage === "Expired")
    next = { party: "client_owner", label: "Review the expired agreement" };
  // Settled outcomes such as confirmed closure need no owner review.
  if (!next && !dualWrite) return null;
  const nearDeadline =
    deadlineAt !== null && deadlineAt - now <= DEADLINE_WATCH_MS;
  const stalledSince =
    next?.party === "signudoc" &&
    candidate.updatedAt != null &&
    now - candidate.updatedAt * 1000 > AUTOMATIC_STEP_STALE_MS
      ? candidate.updatedAt * 1000
      : null;
  const urgency =
    attention ||
    stalledSince !== null ||
    dualWrite?.state === "uncertain" ||
    dualWrite?.state === "failed" ||
    overdue
      ? "attention"
      : next?.party === "client_owner" || dualWrite?.state === "pending"
        ? "action"
        : nearDeadline
          ? "watch"
          : null;
  if (!urgency) return null;
  return {
    key: `agreement:${client.workspaceId}:${candidate.id}`,
    kind: "agreement",
    clientWorkspaceId: client.workspaceId,
    clientName: client.name,
    label: "Agreement",
    handle: shortHandle(candidate.id),
    stage: record.stage,
    urgency,
    next,
    dualWrite,
    safeStep:
      safeStepFor(dualWrite?.state) ??
      (stalledSince !== null
        ? "This automatic step has not advanced for over a day. The client owner reopening the agreement re-reads its saved state from Dual first; nothing is resent from here."
        : null),
    evidence: record.refs.flatMap((ref) =>
      ref.kind === "object" || ref.kind === "action"
        ? [{ label: ref.label, kind: ref.kind, value: ref.value }]
        : [],
    ),
    deadline:
      deadlineAt === null
        ? null
        : { at: deadlineAt, label: "Signing deadline", dateOnly: false },
    handoff: { path: record.href, label: "Agreement in the client workspace" },
    since: candidate.createdAt === null ? null : candidate.createdAt * 1000,
  };
}

/**
 * Agreement items for one scoped client, read with existing item progress in
 * the caller's read snapshot. The candidate query joins the provider scope, so
 * nothing is read for a client that is not active under its grant.
 */
export async function readClientAgreementQueue(
  db: DbExecutor,
  network: ProviderNetwork,
  client: ScopedClient,
  now: number,
): Promise<QueueSection> {
  const section = emptySection();
  const summary = summaryFor(section.summaries, client.workspaceId);
  const candidates = await readCandidates(
    db,
    network,
    [client],
    Math.floor(now / 1000),
  );
  if (!candidates.length) return section;
  summary.notExamined += Math.max(0, candidates[0].total - candidates.length);
  const writes = await readWorkspaceTenantWrites(
    db,
    client.workspaceId,
    candidates.map(({ id }) => id),
  );
  for (const candidate of candidates) {
    const record = await readAgreementProgress(
      db,
      client.workspaceId,
      candidate.id,
      network,
      { role: "owner", walletId: client.walletId },
      now,
    );
    const item = agreementItem(
      client,
      candidate,
      record,
      writes.filter(({ envelopeId }) => envelopeId === candidate.id),
      now,
    );
    if (item) countItem(section, item);
    else if (record.next) summary.onTrack += 1;
  }
  return section;
}
