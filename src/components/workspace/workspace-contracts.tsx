"use client";

import { DualText } from "@/components/layout/dual-wordmark";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { CalendarClock, FileCheck2, Search } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  EmptyState,
  formatDateTime,
  LoadError,
  PanelSkeleton,
  RefreshButton,
  useMainnetSigning,
} from "@/components/workspace/workspace-ui";
import {
  daysUntil,
  dueStateOf,
  formatDueOn,
  localCalendarDate,
  type DueState,
} from "@/lib/dual-contracts/due";
import type {
  ContractListEntry,
  ContractRegister,
  DueEntry,
} from "@/lib/dual-contracts/register";
import { cn } from "@/lib/cn";

// The signed agreement register: the workspace's signed agreements whose
// records are published, searchable by title or exact reference, each with
// its last proof; and every open obligation and renewal by due date, so what
// is overdue or due soon is the first thing seen. Due states are worked out
// against the viewer's own calendar date.

type Tone = "accent" | "danger" | "neutral" | "success" | "warning";

const PROOF: Record<
  NonNullable<ContractListEntry["proof"]>["outcome"],
  { label: string; tone: Tone }
> = {
  behind: { label: "Dual catching up", tone: "warning" },
  fail: { label: "Proof failed", tone: "danger" },
  pass: { label: "Verified on Dual", tone: "success" },
  unavailable: { label: "Dual unavailable", tone: "warning" },
};

export const DUE_LABELS: Record<DueState, { label: string; tone: Tone }> = {
  closed: { label: "Closed", tone: "neutral" },
  due_soon: { label: "Due soon", tone: "warning" },
  overdue: { label: "Overdue", tone: "danger" },
  upcoming: { label: "Upcoming", tone: "neutral" },
};

export const KIND_LABELS = { obligation: "Obligation", renewal: "Renewal" } as const;

type LoadState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | {
      data: ContractRegister;
      refreshing: boolean;
      status: "ready";
      /** The viewer's calendar date when this was read. */
      today: string;
    };

/** "In 3 days", "Today", "5 days ago": next to the date, never instead of it. */
export function relativeDue(dueOn: string, today: string): string {
  const days = daysUntil(dueOn, today);

  if (days === null) {
    return "";
  }

  if (days === 0) {
    return "Due today";
  }

  if (days === 1) {
    return "Due tomorrow";
  }

  if (days === -1) {
    return "1 day overdue";
  }

  return days > 0 ? `In ${String(days)} days` : `${String(-days)} days overdue`;
}

function DueRow({ entry, today }: { entry: DueEntry; today: string }) {
  const due = DUE_LABELS[dueStateOf({ dueOn: entry.dueOn, status: "open" }, today)];

  return (
    <li className="flex flex-col gap-2 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="flex min-w-0 items-start gap-3">
        <CalendarClock
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-(--secondary)"
        />
        <div className="min-w-0">
          <Link
            className="block truncate text-[0.9375rem] font-bold text-(--fg) hover:underline"
            href={`/workspace/contracts/${entry.envelopeId}#item-${entry.id}`}
          >
            {entry.title}
          </Link>
          <p className="truncate text-xs text-(--tertiary)">
            {KIND_LABELS[entry.kind]} · {entry.agreementTitle} · {entry.businessRef}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">
        <span className="text-sm font-semibold tabular-nums text-(--fg)">
          {formatDueOn(entry.dueOn)}
        </span>
        <span className="text-xs text-(--tertiary)">{relativeDue(entry.dueOn, today)}</span>
        {entry.pending ? (
          <span className="pill pill-accent"><DualText>Confirming on Dual</DualText></span>
        ) : null}
        <span className={cn("pill", `pill-${due.tone}`)}>{due.label}</span>
      </div>
    </li>
  );
}

function DueView({ due, today }: { due: DueEntry[]; today: string }) {
  const states = due.map((entry) =>
    dueStateOf({ dueOn: entry.dueOn, status: "open" }, today),
  );
  const overdue = states.filter((state) => state === "overdue").length;
  const soon = states.filter((state) => state === "due_soon").length;
  const [showAll, setShowAll] = useState(false);
  const actionable = due.filter(
    (_, index) => states[index] === "overdue" || states[index] === "due_soon",
  );
  const shown = showAll ? due : actionable;

  return (
    <section aria-labelledby="contracts-due" className="panel space-y-4 p-6 sm:p-8">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <h2
            className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)"
            id="contracts-due"
          >
            Due and overdue
          </h2>
          <p className="text-sm leading-6 text-(--secondary)" role="status">
            {due.length === 0
              ? "No open obligations or renewals."
              : `${String(overdue)} overdue · ${String(soon)} due within 30 days · ${String(due.length)} open in all`}
          </p>
        </div>
        {due.length > actionable.length || showAll ? (
          <button
            aria-pressed={showAll}
            className="btn-quiet"
            onClick={() => setShowAll((value) => !value)}
            type="button"
          >
            {showAll ? "Show overdue and due soon" : "Show every open item"}
          </button>
        ) : null}
      </div>
      {shown.length === 0 ? (
        due.length === 0 ? null : (
          <p className="well px-4 py-3.5 text-sm leading-6 text-(--secondary)">
            Nothing is overdue or due within 30 days.
          </p>
        )
      ) : (
        <ul className="divide-y divide-(--border)">
          {shown.map((entry) => (
            <DueRow entry={entry} key={entry.id} today={today} />
          ))}
        </ul>
      )}
    </section>
  );
}

function AgreementRow({
  entry,
  today,
}: {
  entry: ContractListEntry;
  today: string;
}) {
  const { proof } = entry;
  const next = entry.items.nextDueOn;
  const nextState = next ? dueStateOf({ dueOn: next, status: "open" }, today) : null;
  const summary = [
    entry.items.open > 0 ? `${String(entry.items.open)} open` : null,
    entry.items.closed > 0 ? `${String(entry.items.closed)} closed` : null,
    entry.items.pending > 0 ? `${String(entry.items.pending)} confirming` : null,
  ].filter(Boolean);

  return (
    <li className="flex flex-col gap-2 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="flex min-w-0 items-start gap-3">
        <FileCheck2
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-(--secondary)"
        />
        <div className="min-w-0">
          <Link
            className="block truncate text-[0.9375rem] font-bold text-(--fg) hover:underline"
            href={`/workspace/contracts/${entry.envelopeId}`}
          >
            {entry.title}
          </Link>
          <p className="text-xs text-(--tertiary)">
            {entry.businessRef} · Signed {formatDateTime(entry.completedAt)}
          </p>
          <p className="text-xs text-(--secondary)">
            {summary.length > 0 ? summary.join(" · ") : "No obligations or renewals"}
            {next && nextState ? (
              <>
                {" · Next due "}
                <span
                  className={cn(
                    "font-semibold",
                    nextState === "overdue" && "text-(--danger)",
                  )}
                >
                  {formatDueOn(next)}
                </span>
              </>
            ) : null}
          </p>
        </div>
      </div>
      {proof ? (
        <span
          className={cn("pill shrink-0", `pill-${PROOF[proof.outcome].tone}`)}
          title={`Last checked ${formatDateTime(proof.checkedAt)}`}
        >
          <DualText>{PROOF[proof.outcome].label}</DualText>
        </span>
      ) : (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <span className="pill pill-neutral"><DualText>Recorded on Dual</DualText></span>
          <Link
            aria-label={`Verify PDF for ${entry.title}`}
            className="btn-quiet"
            href={`/workspace/contracts/${entry.envelopeId}#contract-proof`}
          >
            Verify PDF
          </Link>
        </div>
      )}
    </li>
  );
}

export function WorkspaceContracts() {
  const mainnet = useMainnetSigning();
  const router = useRouter();
  const searchId = useId();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [reads, setReads] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const path = query
      ? `/api/workspace/contracts?q=${encodeURIComponent(query)}`
      : "/api/workspace/contracts";

    fetch(path, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const payload = (await response.json().catch(() => null)) as {
          code?: string;
          error?: string;
          register?: ContractRegister;
        } | null;

        if (response.status === 401) {
          router.replace("/workspace/start?mode=sign-in&ended=1");
          return;
        }

        if (response.status === 409 && payload?.code === "wrong_step") {
          router.replace("/workspace/start");
          return;
        }

        if (!response.ok || !payload?.register) {
          setState({
            message: payload?.error ?? "The register could not be read.",
            status: "error",
          });
          return;
        }

        setState({
          data: payload.register,
          refreshing: false,
          status: "ready",
          today: localCalendarDate(),
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setState({ message: "The connection dropped. Try again.", status: "error" });
        }
      });

    return () => controller.abort();
  }, [query, reads, router]);

  const refresh = useCallback(() => {
    setState((current) =>
      current.status === "ready" ? { ...current, refreshing: true } : { status: "loading" },
    );
    setReads((count) => count + 1);
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setState((current) =>
      current.status === "ready" ? { ...current, refreshing: true } : { status: "loading" },
    );
    setQuery(draft.trim());
    setReads((count) => count + 1);
  }

  const busy =
    state.status === "loading" || (state.status === "ready" && state.refreshing);

  return (
    <div className="space-y-5">
      <section className="panel flex flex-col gap-5 px-6 py-6 sm:flex-row sm:items-start sm:justify-between sm:px-8 sm:py-7">
        <div className="min-w-0 space-y-1.5">
          <h1 className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
            Signed agreements
          </h1>
          <p className="max-w-2xl text-[0.9375rem] leading-6 text-(--secondary)">
            Find the sealed PDF, verify it against your organization’s record on <DualText>Dual</DualText>{" "}
            {mainnet ? "Mainnet" : "Sandbox"}, and track obligations and renewals.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <RefreshButton busy={busy} onRefresh={refresh} />
        </div>
      </section>

      {state.status === "loading" ? (
        <section aria-busy="true" className="panel p-6 sm:p-8">
          <PanelSkeleton rows={4} />
        </section>
      ) : state.status === "error" ? (
        <LoadError message={state.message} onRetry={refresh} />
      ) : (
        <>
          <DueView due={state.data.due} today={state.today} />

          <section aria-labelledby="contracts-register" className="panel space-y-5 p-6 sm:p-8">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
              <h2
                className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)"
                id="contracts-register"
              >
                Find an agreement
              </h2>
              <form
                className="flex w-full max-w-md items-end gap-2"
                onSubmit={submit}
                role="search"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <label
                    className="block text-[0.8125rem] font-semibold text-(--secondary)"
                    htmlFor={searchId}
                  >
                    Search by title or exact reference
                  </label>
                  <input
                    className="field-input"
                    id={searchId}
                    maxLength={160}
                    onChange={(event) => setDraft(event.currentTarget.value)}
                    placeholder="Supply agreement, or SDT-…"
                    type="search"
                    value={draft}
                  />
                </div>
                <Button disabled={busy} type="submit" variant="outline">
                  <Search aria-hidden="true" />
                  Search
                </Button>
              </form>
            </div>

            {state.data.agreements.length === 0 ? (
              <EmptyState
                action={
                  query ? (
                    <button
                      className="btn-quiet"
                      onClick={() => {
                        setDraft("");
                        setQuery("");
                        setReads((count) => count + 1);
                      }}
                      type="button"
                    >
                      Clear the search
                    </button>
                  ) : undefined
                }
                body={
                  query
                    ? state.data.search.reference
                      ? "No signed agreement of this workspace has exactly that reference, or its title does not contain it."
                      : "No signed agreement's title contains that."
                    : "Agreements appear here once every guest has signed and the completed agreement is recorded on the network."
                }
                title={query ? "Nothing matches" : "No signed agreements yet"}
              />
            ) : (
              <>
                <ul className="divide-y divide-(--border)">
                  {state.data.agreements.map((entry) => (
                    <AgreementRow entry={entry} key={entry.envelopeId} today={state.today} />
                  ))}
                </ul>
                {state.data.truncated ? (
                  <p className="text-xs text-(--tertiary)">
                    Showing the newest {String(state.data.agreements.length)}. Search to find an older one.
                  </p>
                ) : null}
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}
