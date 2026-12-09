"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";
import { useEffect, useState } from "react";
import { useWorkspacePublicOrigin } from "@/components/workspace/workspace-ui";
import { Button } from "@/components/ui/button";
import type { invitationControlView } from "@/lib/dual-tenant/link-controls";

type View = Awaited<ReturnType<typeof invitationControlView>>;
type Action = "resend" | "replace";
type Request = { requestId: string; position: number; action: Action };
export function WorkspaceInvitationControls({
  agreementId,
}: {
  agreementId: string;
}) {
  const origin = useWorkspacePublicOrigin();
  const [feeDigest, setFeeDigest] = useState("");
  const path =
    "/api/workspace/agreements/" +
    encodeURIComponent(agreementId) +
    "/invitations";
  const [view, setView] = useState<View | null>(null),
    [position, setPosition] = useState(""),
    [replace, setReplace] = useState(false),
    [generation, refresh] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [pending, setPending] = useState<Request | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    fetch(path, { cache: "no-store", signal: ctrl.signal })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw Error(data.error);
        if (!ctrl.signal.aborted) setView(data);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted)
          setError(e.message || "Invitations could not be loaded.");
      });
    return () => ctrl.abort();
  }, [path, generation]);
  const run = async (input: Request, digest?: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setPending(input);
    try {
      const response = await fetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...input, confirm: true, feeDigest: digest }),
        }),
        data = await response.json();
      if (!response.ok)
        throw Error(data.error || "The request could not be confirmed.");
      if (data.feeReview) { setFeeDigest(data.feeReview.digest); return; }
      setFeeDigest("");
      setPending(null);
      setReplace(false);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "The request could not be confirmed.",
      );
    } finally {
      setBusy(false);
      refresh((x) => x + 1);
    }
  };
  if (
    (!view && !error) ||
    (view &&
      !view.targets.length &&
      !view.operations.length &&
      !view.turnUnavailable &&
      !error)
  )
    return null;
  return (
    <section className="well space-y-3 p-5" aria-label="Signing invitations">
      <h3 className="font-semibold">Signing invitations</h3>
      {error && <p role="alert">{error}</p>}
      {view?.turnUnavailable && (
        <div className="space-y-1 text-sm">
          <p>The current signing turn could not be confirmed.</p>
          <button
            className="btn-quiet"
            disabled={busy}
            onClick={() => refresh((x) => x + 1)}
          >
            Check again
          </button>
        </div>
      )}
      {feeDigest && pending && <div className="well grid gap-2 p-4">
        <strong>Review Mainnet invitation replacement</strong>
        <p>Replacing the link for recipient {pending.position} records one policy action on Mainnet. A first use can also create a template. Your organization pays the unquoted network fees.</p>
        <button type="button" className="btn-primary" disabled={busy} onClick={() => void run(pending, feeDigest)}>Approve fees and replace link</button>
        <button type="button" className="btn-quiet" onClick={() => {setFeeDigest(""); setPending(null);}}>Cancel review</button>
      </div>}
      {view?.targets.length ? (
        <>
          <label className="block text-sm">
            Invited recipient
            <select
              className="mt-1 block w-full"
              value={position}
              disabled={busy || !!pending}
              onChange={(e) => {
                setPosition(e.target.value);
                setReplace(false);
              }}
            >
              <option value="">Select a recipient</option>
              {view.targets.map((t) => (
                <option key={t.position} value={t.position}>
                  {t.position}. {t.name}
                </option>
              ))}
            </select>
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy || !position || !!pending}
              onClick={() =>
                void run({
                  action: "resend",
                  position: Number(position),
                  requestId: crypto.randomUUID(),
                })
              }
            >
              Resend current link
            </Button>
            <button
              className="btn-quiet"
              disabled={busy || !position || !!pending}
              onClick={() => setReplace(!replace)}
            >
              Replace link…
            </button>
          </div>
          {replace && (
            <div className="space-y-2">
              <p>
                The old link closes immediately. This recipient must open the
                replacement, get a new email code and complete the fields again.
              </p>
              <Button
                disabled={busy || !!pending}
                onClick={() =>
                  void run({
                    action: "replace",
                    position: Number(position),
                    requestId: crypto.randomUUID(),
                  })
                }
              >
                Confirm replacement
              </Button>
            </div>
          )}
        </>
      ) : null}
      {pending &&
        !view?.operations.some(
          (o) =>
            o.id === pending.requestId &&
            (o.state === "held" || o.state === "ready"),
        ) && (
          <button
            className="btn-quiet"
            disabled={busy}
            onClick={() => void run(pending)}
          >
            Check this request
          </button>
        )}
      {pending && error && !busy && (
        <button
          className="btn-quiet"
          onClick={() => {
            setPending(null);
            setReplace(false);
            refresh((x) => x + 1);
          }}
        >
          Back to invitations
        </button>
      )}
      {view?.operations.map((o) => (
        <div key={o.id} className="space-y-1 text-sm">
          <p>
            Recipient {o.position} ·{" "}
            {o.purpose === "replace" ? "Replacement" : "Resend"} ·{" "}
            {dualLabel(o.state === "sent"
              ? "Emailed"
              : o.state === "unknown"
                ? "Delivery unconfirmed"
                : o.state === "held"
                  ? "Old link held while Dual confirms"
                  : "Ready to email")}
          </p>
          {o.objectId && (
            <a
              className="mr-3 underline"
              href={
                origin + "/public/objects/" +
                encodeURIComponent(o.objectId)
              }
              target="_blank"
              rel="noreferrer"
            ><DualText>
              Dual receipt object
            </DualText></a>
          )}
          {o.actionId && (
            <a
              className="underline"
              href={
                origin + "/public/action-logs?id=" +
                encodeURIComponent(o.actionId)
              }
              target="_blank"
              rel="noreferrer"
            ><DualText>
              Dual action history
            </DualText></a>
          )}
          {(o.state === "held" || o.state === "ready") && (
            <button
              className="btn-quiet"
              disabled={busy}
              onClick={() =>
                void run({
                  action: o.purpose as Action,
                  position: o.position,
                  requestId: o.id,
                })
              }
            >
              Continue this request
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
