"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { deliveryHistory } from "@/lib/verified-events/outbox";
import type { subscriptionViews } from "@/lib/verified-events/subscriptions";

type View = {
  registryProblem: string | null;
  destinations: { id: string; label: string; url: string }[];
  subscriptions: Awaited<ReturnType<typeof subscriptionViews>>;
  deliveries: Awaited<ReturnType<typeof deliveryHistory>>;
};
const path = "/api/workspace/verified-events";
export function WorkspaceVerifiedEvents() {
  const [view, setView] = useState<View | null>(null),
    [selected, select] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [refresh, setRefresh] = useState(0);
  const [mainnetReview, setMainnetReview] = useState<{
    body: Record<string, unknown>;
    digest: string;
    summary: string;
  } | null>(null);
  const pending = useRef<{ id: string; destination: string } | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    async function read() {
      try {
        const res = await fetch(path, {
            signal: ctrl.signal,
            cache: "no-store",
          }),
          v = await res.json();
        if (!res.ok) throw new Error(v.error ?? "Events could not be loaded.");
        if (!ctrl.signal.aborted) setView(v);
      } catch (e) {
        if (!ctrl.signal.aborted)
          setError(
            e instanceof Error ? e.message : "Events could not be loaded.",
          );
      }
    }
    void read();
    return () => ctrl.abort();
  }, [refresh]);
  async function act(data: Record<string, unknown>) {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...data, confirm: true }),
        }),
        v = await res.json();
      if (!res.ok)
        throw new Error(v.error ?? "The action could not be completed.");
      if (v.mainnetReview?.digest && typeof v.mainnetReview.digest === "string") {
        setMainnetReview({
          body: data,
          digest: v.mainnetReview.digest,
          summary:
            typeof v.mainnetReview.summary === "string"
              ? v.mainnetReview.summary
              : "Review this Mainnet policy operation before authorizing its fee.",
        });
        return;
      }
      setMainnetReview(null);
      if (data.action === "authorize") pending.current = null;
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "The action could not be completed.",
      );
    } finally {
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  }
  function add() {
    if (pending.current?.destination !== selected)
      pending.current = { id: crypto.randomUUID(), destination: selected };
    void act({ action: "authorize", ...pending.current });
  }
  return (
    <div className="max-w-4xl space-y-5">
      <h1 className="text-2xl font-semibold">Completion webhooks</h1>
      <p><DualText>
        Send a signed event when a newly completed agreement’s sealed PDF and
        Dual record both verify.
      </DualText></p>
      {error && <p role="alert">{error}</p>}
      {mainnetReview && (
        <section className="well space-y-3 p-5" role="status">
          <h2 className="font-semibold">Authorize Mainnet policy fee</h2>
          <p className="text-sm">{dualLabel(mainnetReview.summary)}</p>
          <p className="break-all font-mono text-xs">Review digest {mainnetReview.digest}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy}
              onClick={() =>
                void act({
                  ...mainnetReview.body,
                  mainnetReviewSha256: mainnetReview.digest,
                })
              }
            >
              Authorize fee and continue
            </Button>
            <Button disabled={busy} onClick={() => setMainnetReview(null)} variant="outline">
              Cancel
            </Button>
          </div>
        </section>
      )}
      {view && (
        <>
          <section className="well space-y-3 p-5">
            <h2 className="font-semibold">Destinations</h2>
            {view.registryProblem && (
              <p role="status">{view.registryProblem}</p>
            )}
            {view.destinations.length ? (
              <>
                <label className="block text-sm">
                  Registered HTTPS endpoint
                  <select
                    className="mt-1 block w-full rounded-md border p-2"
                    value={selected}
                    onChange={(e) => select(e.target.value)}
                  >
                    <option value="">Select a destination</option>
                    {view.destinations.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.label} · {d.url}
                      </option>
                    ))}
                  </select>
                </label>
                <Button
                  disabled={
                    busy ||
                    !selected ||
                    view.subscriptions.some(
                      (s) => s.canRevoke && s.destination === selected,
                    )
                  }
                  onClick={add}
                >
                  Authorize completion events
                </Button>
              </>
            ) : (
              <p>
                A deployment administrator can register an HTTPS receiver to
                enable subscriptions.
              </p>
            )}
            {view.subscriptions.map((s) => (
              <div className="space-y-2 border-t pt-3" key={s.id}>
                <h3>
                  {s.label} · {s.status}
                </h3>
                <p className="text-sm">
                  Agreement completions in this workspace · {s.id}
                </p>
                <details>
                  <summary><DualText>Verification key and Dual receipts</DualText></summary>
                  {s.status === "active" || s.status === "revoked" ? (
                    <pre className="overflow-x-auto text-xs">{s.publicKey}</pre>
                  ) : (
                    <p>The current policy could not be verified.</p>
                  )}
                  {s.grant && (
                    <p className="break-all text-xs">
                      Policy object {s.grant.objectId} · Authorization{" "}
                      {s.grant.actionId}
                    </p>
                  )}
                  {s.revocation && (
                    <p className="break-all text-xs">
                      Revocation {s.revocation.actionId}
                    </p>
                  )}
                </details>
                {s.status === "confirming" && (
                  <Button
                    disabled={busy}
                    variant="outline"
                    onClick={() =>
                      act({
                        action: "authorize",
                        id: s.id,
                        destination: s.destination,
                      })
                    }
                  >
                    Check authorization
                  </Button>
                )}
                {s.canRevoke && (
                  <Button
                    disabled={busy}
                    variant="outline"
                    onClick={() => act({ action: "revoke", id: s.id })}
                  >
                    {s.status === "revoking"
                      ? "Check revocation"
                      : "Revoke subscription"}
                  </Button>
                )}
              </div>
            ))}
          </section>
          <section className="well space-y-3 p-5">
            <div className="flex flex-wrap justify-between gap-2">
              <h2 className="font-semibold">Delivery history</h2>
              <Button
                disabled={busy}
                onClick={() => act({ action: "scan" })}
                variant="outline"
              >
                Check new completions
              </Button>
            </div>
            {!view.deliveries.length && <p>No completion deliveries yet.</p>}
            {view.deliveries.map((d) => (
              <div className="space-y-1 border-t pt-3" key={d.id}>
                <h3 className="font-medium">
                  {
                    view.subscriptions.find((s) => s.id === d.subscription)
                      ?.label
                  }{" "}
                  · {d.state}
                </h3>
                <p className="break-all text-xs">
                  {d.eventId ?? "Awaiting verified completion"} ·{" "}
                  {new Date(d.publishedAt).toLocaleString()}
                </p>
                {d.detail && <p className="text-sm">{d.detail}</p>}
                {d.completion && (
                  <details className="text-sm">
                    <summary>Verified agreement in this delivery</summary>
                    <dl className="break-all text-xs">
                      <dt><DualText>Dual agreement</DualText></dt>
                      <dd>{d.completion.object_id}</dd>
                      <dt>Completion action</dt>
                      <dd>{d.completion.completion_action_id}</dd>
                      <dt>State change</dt>
                      <dd>{d.completion.state_change_id}</dd>
                      <dt>State hash</dt>
                      <dd>{d.completion.state_hash}</dd>
                      <dt>Sealed PDF SHA-256</dt>
                      <dd>{d.completion.sealed_pdf_sha256}</dd>
                    </dl>
                  </details>
                )}
                {d.attempts > 0 && (
                  <details>
                    <summary>
                      {d.attempts} delivery{" "}
                      {d.attempts === 1 ? "attempt" : "attempts"}
                    </summary>
                    {d.history.map((t) => (
                      <p key={t.attempt} className="text-sm">
                        Attempt {t.attempt} · {t.outcome}
                        {t.status ? " · HTTP " + t.status : ""}
                      </p>
                    ))}
                  </details>
                )}
                {d.state !== "sending" &&
                  view.subscriptions.some(
                    (s) => s.id === d.subscription && s.status === "active",
                  ) && (
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        act({
                          action: "replay",
                          id: d.id,
                          subscription: d.subscription,
                        })
                      }
                    >
                      {d.eventId ? "Replay same event" : "Verify and deliver"}
                    </Button>
                  )}
              </div>
            ))}
          </section>
        </>
      )}
      <Button
        variant="ghost"
        disabled={busy}
        onClick={() => {
          setError("");
          setRefresh((n) => n + 1);
        }}
      >
        Refresh history
      </Button>
    </div>
  );
}
