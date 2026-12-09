"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";
import Link from "next/link";
import { followSubmittedReceipt } from "../workspace/submitted-receipt";
import { useEffect, useRef, useState } from "react";
import { useMainnetSigning } from "../workspace/workspace-ui";
type Form = {
  id: string;
  title: string;
  path: string | null;
  objectId: string | null;
  publicationSubmitted: boolean;
  revocationAction: string | null;
  revokeRequested: boolean;
  expiresAt: number;
  expired: boolean;
};
type Submission = {
  id: string;
  formId: string;
  name: string;
  email: string;
  application: string;
  acceptanceObject: string | null;
  conversionPending: boolean;
  conversionSubmitted: boolean;
  envelopeId: string | null;
};
type View = {
  templates: { id: string; name: string }[];
  forms: Form[];
  applications: Submission[];
};
async function loadForms(signal?: AbortSignal): Promise<View> {
  const r = await fetch("/api/workspace/intake", { cache: "no-store", signal });
  const data = await r.json();
  if (!r.ok) throw Error(data.error ?? "Unable to load request forms.");
  return data;
}

function DualProof({
  id,
  action = false,
  children,
}: {
  id: string;
  action?: boolean;
  children: React.ReactNode;
}) {
  const mainnet = useMainnetSigning();
  const path = action
    ? "/public/action-logs?id=" + encodeURIComponent(id)
    : "/public/objects/" + encodeURIComponent(id);
  return (
    <a
      className="btn-quiet"
      target="_blank"
      rel="noreferrer"
      href={(mainnet ? "https://api.dual.network" : "https://api-sandbox.dual.network") + path}
    >
      {children}
    </a>
  );
}

export function ManageIntake() {
  const [view, setView] = useState<View | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [review, setReview] = useState(""),
    [confirmRevoke, setConfirmRevoke] = useState("");
  const [mainnetReview, setMainnetReview] = useState<{ path: string; payload: Record<string, unknown>; digest: string; summary: string } | null>(null);
  const tracking = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    loadForms(abort.signal)
      .then(setView)
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => {
      abort.abort();
      tracking.current?.abort();
    };
  }, []);
  async function act(path: string, payload: Record<string, unknown>) {
    setBusy(true);
    setError("");
    const ctrl = new AbortController();
    tracking.current = ctrl;
    try {
      const started = await fetch("/api/workspace/intake" + path, {
        method: "POST",
        signal: ctrl.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...payload, confirm: true }),
      });
      const r = await followSubmittedReceipt(started, ctrl.signal, () =>
        setChecking(true),
      );
      const result = await r.json();
      if (!r.ok)
        throw Error(result.error ?? "The action could not be confirmed.");
      if (typeof result.mainnetReview?.digest === "string") {
        setMainnetReview({ path, payload, digest: result.mainnetReview.digest, summary: typeof result.mainnetReview.summary === "string" ? result.mainnetReview.summary : "Review this Mainnet operation." });
        return false;
      }
      setMainnetReview(null);
      setReview("");
      setConfirmRevoke("");
      setView(await loadForms());
      return true;
    } catch (e) {
      if (ctrl.signal.aborted) return false;
      setError(
        e instanceof Error ? e.message : "The action could not be confirmed.",
      );
      await loadForms()
        .then(setView)
        .catch(() => {});
      return false;
    } finally {
      setBusy(false);
      setChecking(false);
    }
  }
  return (
    <main className="space-y-5">
      <h1 className="text-3xl font-bold">Request forms</h1>
      {checking && <p role="status"><DualText>Checking the submitted action on Dual…</DualText></p>}
      {error && (
        <p role="alert" className="notice notice-danger">
          {error}
        </p>
      )}
      {mainnetReview && (
        <section className="well space-y-3 p-4" role="status">
          <p>{dualLabel(mainnetReview.summary)}</p>
          <p className="break-all font-mono text-xs">Review digest {mainnetReview.digest}</p>
          <button className="btn-primary" disabled={busy} onClick={() => void act(mainnetReview.path, { ...mainnetReview.payload, mainnetReviewSha256: mainnetReview.digest })}>
            Authorize Mainnet fee and continue
          </button>
          <button className="btn-quiet" disabled={busy} onClick={() => setMainnetReview(null)}>Cancel</button>
        </section>
      )}
      {!view ? (
        <p role="status">Loading forms…</p>
      ) : (
        <>
          <form
            className="panel space-y-3 p-5"
            onSubmit={async (e) => {
              e.preventDefault();
              const el = e.currentTarget;
              const data = new FormData(el);
              const key =
                "intake-create:" +
                String(data.get("templateId")) +
                ":" +
                String(data.get("title")) +
                ":" +
                String(data.get("expiresInDays"));
              const requestKey =
                sessionStorage.getItem(key) ?? crypto.randomUUID();
              sessionStorage.setItem(key, requestKey);
              if (
                await act("", {
                  title: data.get("title"),
                  templateId: data.get("templateId"),
                  expiresInDays: Number(data.get("expiresInDays")),
                  requestKey,
                })
              ) {
                sessionStorage.removeItem(key);
                el.reset();
              }
            }}
          >
            <h2 className="font-bold">Publish a form</h2>
            {view.templates.length === 0 ? (
              <p>
                Save an agreement with one signer as a template to publish a
                request form.
              </p>
            ) : (
              <>
                <label className="block">
                  Agreement template
                  <select className="field-input" name="templateId" required>
                    {view.templates.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  Public form title
                  <input
                    className="field-input"
                    name="title"
                    required
                    maxLength={120}
                    placeholder="Request a supplier agreement"
                  />
                </label>
                <label className="block">
                  Open for (days)
                  <input
                    className="field-input"
                    type="number"
                    name="expiresInDays"
                    min={1}
                    max={60}
                    required
                    defaultValue={14}
                  />
                </label>
                <button className="btn-primary" disabled={busy}><DualText>
                  Publish on Dual
                </DualText></button>
              </>
            )}
          </form>
          {view.forms.map((f) => {
            const expired = f.expired,
              closed = expired || f.revokeRequested;
            const requests = view.applications.filter((a) => a.formId === f.id);
            return (
              <section key={f.id} className="panel space-y-3 p-5">
                <h2 className="text-xl font-bold">{f.title}</h2>
                <p>
                  {dualLabel(f.revocationAction
                    ? "Revoked"
                    : f.revokeRequested
                      ? "Revocation pending"
                      : expired
                        ? "Expired"
                        : f.objectId
                          ? "Published"
                          : f.publicationSubmitted
                            ? "Awaiting Dual receipt"
                            : "Publication needs review")}{" "}
                  · {new Date(f.expiresAt).toLocaleDateString()}
                </p>
                {f.objectId && (
                  <DualProof id={f.objectId}><DualText>Form policy on Dual</DualText></DualProof>
                )}
                {f.revocationAction && (
                  <DualProof id={f.revocationAction} action><DualText>
                    Revocation on Dual
                  </DualText></DualProof>
                )}
                {f.path && !closed && (
                  <Link className="btn-quiet" href={f.path}>
                    Open shareable form
                  </Link>
                )}
                {!f.path && !closed && (
                  <button
                    className="btn-quiet"
                    disabled={busy}
                    onClick={() => void act("/" + f.id, { action: "publish" })}
                  >
                    {f.publicationSubmitted
                      ? "Check publication"
                      : "Review publication"}
                  </button>
                )}
                {f.path &&
                  !f.revocationAction &&
                  (confirmRevoke === f.id || f.revokeRequested ? (
                    <button
                      className="btn-quiet-danger"
                      disabled={busy}
                      onClick={() => void act("/" + f.id, { action: "revoke" })}
                    >
                      {dualLabel(f.revokeRequested
                        ? "Check revocation"
                        : "Confirm revocation on Dual")}
                    </button>
                  ) : (
                    <button
                      className="btn-quiet"
                      disabled={busy}
                      onClick={() => setConfirmRevoke(f.id)}
                    >
                      Revoke form
                    </button>
                  ))}
                {requests.length > 0 && <h3 className="font-bold">Requests</h3>}
                {requests.map((a) => (
                  <article key={a.id} className="well space-y-2 p-3">
                    <p>
                      {a.name} · {a.email}
                    </p>
                    <p className="whitespace-pre-wrap break-words">
                      {a.application}
                    </p>
                    {a.conversionPending && !a.envelopeId && (
                      <p role="status">
                        {dualLabel(a.acceptanceObject
                          ? "Acceptance recorded on Dual. The draft is on hold until the template and its approval settings can be verified."
                          : a.conversionSubmitted
                            ? "Awaiting the acceptance receipt from Dual."
                            : "Review this request to continue preparing its draft.")}
                      </p>
                    )}
                    {a.acceptanceObject && (
                      <DualProof id={a.acceptanceObject}><DualText>
                        Reviewed request on Dual
                      </DualText></DualProof>
                    )}
                    {a.envelopeId ? (
                      <Link
                        className="btn-quiet"
                        href={"/workspace/agreements/" + a.envelopeId}
                      >
                        Open agreement
                      </Link>
                    ) : (
                      !closed &&
                      (review === a.id ? (
                        <>
                          <p>
                            Create a draft for {a.name} at {a.email}? You can
                            review the document and approve sending it from the
                            agreement page.
                          </p>
                          <button
                            className="btn-primary"
                            disabled={busy}
                            onClick={() =>
                              void act("/" + f.id, {
                                action: "convert",
                                requestId: a.id,
                              })
                            }
                          >
                            Confirm and create draft
                          </button>
                        </>
                      ) : (
                        <button
                          className="btn-quiet"
                          disabled={busy}
                          onClick={() => setReview(a.id)}
                        >
                          {a.conversionPending
                            ? "Resume draft"
                            : "Review request"}
                        </button>
                      ))
                    )}
                  </article>
                ))}
              </section>
            );
          })}
        </>
      )}
    </main>
  );
}
