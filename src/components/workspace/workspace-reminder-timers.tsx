"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { TimedReminderView } from "@/lib/dual-tenant/timed-reminders";
const date = (unix: number) => new Date(unix * 1000).toLocaleString();
const localDate = (unix: number) => {
  const d = new Date(unix * 1000);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
};
const time = (s: string) => Math.floor(Date.parse(s) / 1000);
export function WorkspaceReminderTimers({
  agreementId,
}: {
  agreementId: string;
}) {
  const path =
    "/api/workspace/agreements/" +
    encodeURIComponent(agreementId) +
    "/reminder-timers";
  const [view, setView] = useState<TimedReminderView | null>(null),
    [reload, refresh] = useState(0),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [review, select] = useState(""),
    [due, setDue] = useState(""),
    [cutoff, setCutoff] = useState("");
  const [feeReview, setFeeReview] = useState<{
    digest: string;
    summary: string;
    body: Record<string, unknown>;
  } | null>(null);
  const target = view?.targets.find((t) => t.review === review);
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      try {
        const r = await fetch(path, {
            signal: controller.signal,
            cache: "no-store",
          }),
          json = await r.json();
        if (!r.ok) throw new Error(json.error);
        if (!controller.signal.aborted) {
          setView(json.view);
          setError("");
        }
      } catch (e) {
        if (!controller.signal.aborted)
          setError(
            e instanceof Error ? e.message : "The timer could not be loaded.",
          );
      }
    }
    void read();
    return () => controller.abort();
  }, [path, reload]);
  async function act(
    action: "schedule" | "revoke" | "check" | "lookup",
    id: string,
    approved = false,
  ) {
    setBusy(true);
    setError("");
    try {
      const body =
        approved && feeReview
          ? { ...feeReview.body, mainnetReviewSha256: feeReview.digest }
          : {
              action,
              id,
              confirm: true,
              ...(action === "schedule"
                ? {
                    review,
                    position: target?.position,
                    dueAt: time(due),
                    expiresAt: time(cutoff),
                  }
                : {}),
            };
      const r = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      if (j.mainnetReview) {
        setFeeReview({ ...j.mainnetReview, body });
        return;
      }
      setFeeReview(null);
      setView(j.view);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "The timer could not be changed.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="well space-y-3 p-5">
      <h3 className="font-semibold">Scheduled reminder</h3>
      {view?.targets.length ? (
        <div className="space-y-3">
          <p className="text-sm">
            Send one reminder on the first worker check in your delivery window.
            You can revoke it until delivery begins.
          </p>
          <label className="block text-sm">
            Guest
            <select
              className="mt-1 block w-full rounded border p-2"
              value={review}
              onChange={(e) => {
                setFeeReview(null);
                select(e.target.value);
                setDue("");
                setCutoff("");
              }}
            >
              <option value="">Select a guest</option>
              {view.targets.map((t) => (
                <option key={t.review} value={t.review}>
                  {t.position}. {t.name} · {t.email}
                </option>
              ))}
            </select>
          </label>
          {target && (
            <>
              <p className="text-sm">
                The invitation expires {date(target.expiresAt)}. Times below use
                your local time zone.
              </p>
              <label className="block text-sm">
                Remind after{" "}
                <input
                  type="datetime-local"
                  value={due}
                  max={localDate(target.expiresAt)}
                  onChange={(e) => {
                    setFeeReview(null);
                    setDue(e.target.value);
                  }}
                />
              </label>
              <label className="block text-sm">
                Stop trying at{" "}
                <input
                  type="datetime-local"
                  value={cutoff}
                  min={due}
                  max={localDate(target.expiresAt)}
                  onChange={(e) => {
                    setFeeReview(null);
                    setCutoff(e.target.value);
                  }}
                />
              </label>
              <Button
                disabled={
                  busy ||
                  !due ||
                  !cutoff ||
                  time(cutoff) <= time(due) ||
                  time(due) <= view.checkedAt
                }
                onClick={() => act("schedule", crypto.randomUUID())}
              ><DualText>
                Authorize one reminder on Dual
              </DualText></Button>
            </>
          )}
        </div>
      ) : null}
      {view?.turnPending && (
        <p role="status">The guest’s current turn could not be verified.</p>
      )}
      {view &&
        !view.turnPending &&
        !view.targets.length &&
        !view.timers.length && (
          <p className="text-sm">There is no eligible guest to remind.</p>
        )}
      {view?.timers.map((t) => (
        <div key={t.id} className="space-y-1 border-t pt-2 text-sm">
          <p>
            Guest {t.position} · {date(t.dueAt)} to {date(t.expiresAt)}
          </p>
          <p role="status">
            {t.state === "sent"
              ? "Mail provider accepted the reminder."
              : t.state === "leased"
                ? "Handoff recorded. Provider acceptance is unconfirmed."
                : t.revoked
                  ? "Timer revoked."
                  : t.revokeRequested
                    ? "Delivery stopped. Checking native revocation."
                    : t.state === "confirming"
                      ? "Waiting for the owner’s authorization on Dual."
                      : t.state === "scheduled"
                        ? t.expiresAt <= view.checkedAt
                          ? "The delivery window ended before a handoff was recorded."
                          : (t.reason ??
                            "Scheduled. Waiting for an eligible worker check.")
                        : (t.reason ?? "Delivery stopped.")}
          </p>
          {(t.state === "sent" || t.state === "leased") &&
            t.revokeRequested && (
              <p>
                {t.revoked
                  ? "Policy revoked after handoff."
                  : "Revocation pending after handoff."}
              </p>
            )}
          <details>
            <summary>Reminder evidence</summary>
            <ul className="break-all">
              <li>Operation {t.id}</li>
              {t.grant && (
                <li><DualText>
                  Dual policy </DualText>{t.grant.objectId} · grant {t.grant.actionId}
                </li>
              )}
              {t.execution && (
                <li>
                  Worker checked{" "}
                  {new Date(t.execution.checkedAt).toLocaleString()} · agreement{" "}
                  {t.execution.agreementObject} · action{" "}
                  {t.execution.agreementAction} · turn {t.execution.turnAction}{" "}
                  · {t.execution.nativeWrites} native writes
                </li>
              )}
              {t.messageId && <li>Provider message {t.messageId}</li>}
              {t.revocation && <li>Revocation {t.revocation.actionId}</li>}
            </ul>
          </details>
          {t.canLookUp && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => act("lookup", t.id)}
            >
              Look up provider receipt
            </Button>
          )}
          {t.state === "confirming" && !t.revokeRequested && (
            <Button disabled={busy} onClick={() => act("check", t.id)}>
              Check authorization
            </Button>
          )}
          {!t.revoked && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => act("revoke", t.id)}
            >
              {t.revokeRequested ? "Check revocation" : "Revoke timer"}
            </Button>
          )}
        </div>
      ))}
      {feeReview && (
        <div className="space-y-2 border-t pt-3" role="status">
          <p className="text-sm">{dualLabel(feeReview.summary)}</p>
          <p className="break-all text-xs">Review digest {feeReview.digest}</p>
          <Button
            disabled={busy}
            onClick={() =>
              act(
                feeReview.body.action as "schedule" | "revoke" | "check",
                String(feeReview.body.id),
                true,
              )
            }
          >
            Authorize Mainnet fees and continue
          </Button>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => setFeeReview(null)}
          >
            Cancel fee review
          </Button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <Button
        variant="ghost"
        disabled={busy}
        onClick={() => refresh((n) => n + 1)}
      >
        Refresh timer
      </Button>
    </section>
  );
}
