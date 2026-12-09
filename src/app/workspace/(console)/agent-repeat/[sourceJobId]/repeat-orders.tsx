"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { postWorkspace } from "@/components/workspace/workspace-ui";
import {
  approvalRequest,
  type ApprovalState,
  type RepeatRequest,
  type RepeatView,
} from "@/lib/private-agent-repeat/protocol";

const money = (minor: number) =>
  new Intl.NumberFormat("en-AU", {
    style: "currency",
    currency: "AUD",
    currencyDisplay: "code",
  }).format(minor / 100);
const when = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
const stateLabel: Record<ApprovalState, string> = {
  waiting: "Awaiting the seller’s quote",
  review: "Quote needs your review",
  used: "Quote accepted under approval",
  revoked: "Approval revoked",
  expired: "Approval expired",
  deadline_passed: "Delivery deadline passed",
  buyer_accepted: "You accepted the quote in the job",
};

// Only the request reference and the chosen limits are kept for a retry.
// An invitation or seller credential never goes into this slot.
function keepAttempt(key: string, input: RepeatRequest | null) {
  try {
    if (input) sessionStorage.setItem(key, JSON.stringify(input));
    else sessionStorage.removeItem(key);
  } catch {
    /* The in-memory attempt still covers retries in this tab. */
  }
}
function savedAttempt(key: string): RepeatRequest | null {
  try {
    return (
      approvalRequest.safeParse(
        JSON.parse(sessionStorage.getItem(key) ?? "null"),
      ).data ?? null
    );
  } catch {
    return null;
  }
}
function toMinor(value: string) {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return NaN;
  const [dollars, cents = ""] = value.split(".");
  return Number(dollars) * 100 + Number(cents.padEnd(2, "0"));
}
type Reply = { view: RepeatView; jobId?: string };

export function RepeatOrders({ sourceJobId }: { sourceJobId: string }) {
  const path = `/api/workspace/agent-repeat/${encodeURIComponent(sourceJobId)}`;
  const attemptKey = `signudoc-repeat:${sourceJobId}`;
  const [view, setView] = useState<RepeatView | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [cap, setCap] = useState("");
  const [deadline, setDeadline] = useState("");
  const [expiry, setExpiry] = useState("");
  const [attempt, setAttempt] = useState<RepeatRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [newJob, setNewJob] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    fetch(path, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const reply = (await response.json()) as Reply & { error?: string };
        if (!response.ok || !reply.view)
          throw new Error(
            reply.error ?? "The completed job could not be read.",
          );
        if (controller.signal.aborted) return;
        setView(reply.view);
        setError("");
        const saved = savedAttempt(attemptKey);
        const found = reply.view.approvals.find(
          (item) => item.requestId === saved?.requestId,
        );
        if (found) {
          keepAttempt(attemptKey, null);
          setNewJob(found.jobId);
          setAttempt(null);
        } else if (saved) {
          setAttempt(saved);
        }
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted)
          setError(
            e instanceof Error
              ? e.message
              : "The completed job could not be read.",
          );
      });
    return () => controller.abort();
  }, [path, attemptKey, refresh]);

  async function approve(event: FormEvent) {
    event.preventDefault();
    if (!view || busy) return;
    let input = attempt ?? savedAttempt(attemptKey);
    if (!input) {
      const capMinor =
        view.source.brief.pricing === "unpaid" ? 0 : toMinor(cap);
      if (
        !Number.isSafeInteger(capMinor) ||
        capMinor < 0 ||
        capMinor > 100_000_000 ||
        !Number.isFinite(Date.parse(deadline)) ||
        !Number.isFinite(Date.parse(expiry))
      ) {
        setError(
          "Enter an AUD limit with up to two decimal places and choose both dates.",
        );
        return;
      }
      input = {
        action: "approve",
        requestId: crypto.randomUUID(),
        sourceQuoteId: view.source.quoteId,
        sourceDeliveryId: view.source.deliveryId,
        capMinor,
        deadline: new Date(deadline).toISOString(),
        expiresAt: new Date(expiry).toISOString(),
      };
      setAttempt(input);
      keepAttempt(attemptKey, input);
    }
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await postWorkspace<Reply>(path, input);
      if (!result.ok || !result.data?.view || !result.data.jobId) {
        if (result.status >= 400 && result.status < 500) {
          setAttempt(null);
          keepAttempt(attemptKey, null);
        }
        setError(
          result.data?.error ??
            "The approval could not be confirmed. Retry this approval to recover the result.",
        );
        return;
      }
      keepAttempt(attemptKey, null);
      setAttempt(null);
      setNewJob(result.data.jobId);
      setView(result.data.view);
      setCap("");
      setDeadline("");
      setExpiry("");
      setMessage(
        "Repeat job created. Open it to copy the seller’s private invitation.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function revoke(approvalId: string) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await postWorkspace<Reply>(path, {
        action: "revoke",
        approvalId,
      });
      if (!result.ok || !result.data?.view) {
        setError(result.data?.error ?? "Revocation could not be confirmed.");
        setRefresh((n) => n + 1);
        return;
      }
      setView(result.data.view);
      setMessage(
        "Approval revoked. Future quotes on this job need your decision.",
      );
    } finally {
      setBusy(false);
    }
  }
  const source = view?.source;
  return (
    <main className="mx-auto w-full max-w-3xl space-y-6">
      <Link className="text-sm underline" href={`/agent-jobs/${sourceJobId}`}>
        Back to the original job
      </Link>
      <h1 className="text-3xl font-extrabold tracking-tight">
        Work with this seller again
      </h1>
      {error && (
        <p className="text-sm text-(--danger)" role="alert">
          {error}
        </p>
      )}
      {!view &&
        (error ? (
          <Button onClick={() => setRefresh((n) => n + 1)}>Retry</Button>
        ) : (
          <p role="status">Loading the accepted job…</p>
        ))}
      {source && view && (
        <>
          <section className="panel space-y-4 p-6 sm:p-8">
            <div>
              <h2 className="text-xl font-bold">{source.brief.sellerName}</h2>
              <p className="text-sm text-(--secondary)">
                {source.brief.sellerEmail}
              </p>
            </div>
            <h3 className="font-bold">{source.brief.title}</h3>
            <dl className="grid gap-4 text-sm">
              <div>
                <dt className="font-semibold">Scope</dt>
                <dd className="whitespace-pre-wrap">{source.brief.request}</dd>
              </div>
              <div>
                <dt className="font-semibold">Deliverable</dt>
                <dd className="whitespace-pre-wrap">
                  {source.brief.deliverable}
                </dd>
              </div>
              <div>
                <dt className="font-semibold">Acceptance criteria</dt>
                <dd>
                  <ul className="list-disc pl-5">
                    {source.brief.criteria.map((criterion, i) => (
                      <li key={i}>{criterion}</li>
                    ))}
                  </ul>
                </dd>
              </div>
              <div>
                <dt className="font-semibold">
                  Last accepted quote · {money(source.quote.amountMinor)}
                </dt>
                <dd className="whitespace-pre-wrap">{source.quote.terms}</dd>
              </div>
            </dl>
          </section>
          <form onSubmit={approve} className="panel space-y-5 p-6 sm:p-8">
            <h2 className="text-xl font-bold">Approve one repeat order</h2>
            <p className="text-sm">
              The same seller can start work when their quote matches these
              terms and fits your limit. You review any exception in the new
              job.
            </p>
            {attempt ? (
              <p className="text-sm">
                Pending approval for {money(attempt.capMinor)}, due{" "}
                {when(attempt.deadline)}. Approval expires{" "}
                {when(attempt.expiresAt)}.
              </p>
            ) : (
              <fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2">
                <label className="grid gap-1 text-sm font-semibold sm:col-span-2">
                  Maximum price (AUD)
                  <input
                    className="field-input"
                    inputMode="decimal"
                    required
                    type="number"
                    min={source.brief.pricing === "unpaid" ? 0 : 0.01}
                    max={1000000}
                    step="0.01"
                    readOnly={source.brief.pricing === "unpaid"}
                    value={source.brief.pricing === "unpaid" ? "0.00" : cap}
                    onChange={(e) => setCap(e.target.value)}
                  />
                </label>
                <label className="grid gap-1 text-sm font-semibold">
                  Next delivery deadline
                  <input
                    className="field-input"
                    required
                    type="datetime-local"
                    value={deadline}
                    onChange={(e) => setDeadline(e.target.value)}
                  />
                </label>
                <label className="grid gap-1 text-sm font-semibold">
                  Quote approval expires
                  <input
                    className="field-input"
                    required
                    type="datetime-local"
                    value={expiry}
                    onChange={(e) => setExpiry(e.target.value)}
                  />
                </label>
              </fieldset>
            )}
            <p className="text-sm">
              <strong>Payment approver</strong> · Workspace owner (
              {view.paymentApprover}). Payment requires a separate decision.
            </p>
            <Button type="submit" disabled={busy}>
              {busy
                ? "Working…"
                : attempt
                  ? "Retry this approval"
                  : "Approve and create repeat job"}
            </Button>
          </form>
          {message && <p role="status">{message}</p>}
          {newJob && (
            <Link
              className="font-semibold underline"
              href={`/agent-jobs/${newJob}`}
            >
              Open the repeat job
            </Link>
          )}
          {view.approvals.length > 0 && (
            <section className="panel space-y-4 p-6 sm:p-8">
              <div className="flex items-baseline justify-between gap-3">
                <h2 className="text-xl font-bold">Repeat orders</h2>
                <button
                  className="text-sm underline"
                  disabled={busy}
                  onClick={() => setRefresh((n) => n + 1)}
                  type="button"
                >
                  Refresh
                </button>
              </div>
              <ul className="divide-y">
                {view.approvals.map((a) => (
                  <li key={a.id} className="grid gap-2 py-4 text-sm">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <strong>{stateLabel[a.state]}</strong>
                      <Link
                        className="underline"
                        href={`/agent-jobs/${a.jobId}`}
                      >
                        Open job
                      </Link>
                    </div>
                    <p>
                      Limit {money(a.capMinor)}
                      {a.committedMinor !== null &&
                        ` · Accepted at ${money(a.committedMinor)}`}
                    </p>
                    <p className="text-(--secondary)">
                      Due {when(a.deadline)} · Approval expires{" "}
                      {when(a.expiresAt)}
                    </p>
                    {(a.state === "waiting" || a.state === "review") && (
                      <button
                        disabled={busy}
                        type="button"
                        className="w-fit underline"
                        onClick={() => revoke(a.id)}
                      >
                        Revoke approval
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </main>
  );
}
