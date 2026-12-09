"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";
import { useMainnetSigning } from "@/components/workspace/workspace-ui";
import { DUAL_MAINNET_ORIGIN, DUAL_SANDBOX_ORIGIN } from "@/lib/dual-workspace/protocol";
import { useEffect, useRef, useState, type FormEvent } from "react";

type View = {
  templates: { id: string; name: string }[];
  grants: {
    id: string;
    template_id: string;
    origin: string;
    expires_at: number;
    revoke_requested: boolean;
    object_id: string | null;
    minutes: number;
    pending_key: string | null;
    revoke_action: string | null;
  }[];
};
const path = "/api/workspace/integrations";
async function load(signal?: AbortSignal): Promise<View> {
  const r = await fetch(path, { cache: "no-store", signal });
  if (!r.ok) throw Error("Unable to load integrations.");
  return r.json();
}
type IntegrationReview = {
  digest: string; action: "grant" | "revoke"; origin: string; templateId: string; expiresAt: number;
};

export function IntegrationSettings() {
  const mainnet = useMainnetSigning();
  const [review, setReview] = useState<{ details: IntegrationReview; body: Record<string, unknown> } | null>(null);
  const [view, setView] = useState<View | null>(null),
    [message, setMessage] = useState(""),
    [key, setKey] = useState(""),
    [busy, setBusy] = useState(false);
  const request = useRef<{ intent: string; id: string } | null>(null);
  useEffect(() => {
    const a = new AbortController();
    load(a.signal)
      .then(setView)
      .catch(() => {
        if (!a.signal.aborted) setMessage("Unable to load integrations.");
      });
    return () => a.abort();
  }, []);
  async function act(body: Record<string, unknown>) {
    setBusy(true);
    setReview(null);
    setMessage("");
    setKey("");
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, confirm: true }),
      });
      const data = await response.json();
      if (!response.ok)
        throw Error(data.error ?? "Dual could not confirm the change.");
      if (data.feeReview) {
        setReview({details: data.feeReview, body});
        return;
      }
      if (data.credential) setKey(data.credential);
      setMessage(
        data.credential
          ? "Credential granted. Copy it to your application’s server secret store."
          : "Access revoked.",
      );
      request.current = null;
      setView(await load());
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Unable to update access.");
    } finally {
      setBusy(false);
    }
  }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    const body = {
      action: "grant",
      templateId: f.get("template"),
      origin: f.get("origin"),
      minutes: Number(f.get("minutes")),
    };
    const intent = JSON.stringify(body);
    if (request.current?.intent !== intent)
      request.current = { intent, id: crypto.randomUUID() };
    void act({ ...body, requestKey: request.current.id });
  }
  return (
    <main className="space-y-6">
      <h1 className="text-3xl font-bold">Application integrations</h1>
      <p>
        Allow an application to prepare drafts from one template and host guest
        signing on its own site. You review and send each agreement from your
        workspace.
      </p>
      <form onSubmit={create} className="panel grid max-w-xl gap-4 p-5">
        <label className="grid gap-1">
          Single-guest template
          <select name="template" className="field" required>
            <option value="">Choose a template</option>
            {view?.templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1">
          Application origin
          <input
            name="origin"
            className="field"
            type="url"
            placeholder="https://agreements.example.com"
            required
          />
        </label>
        <label className="grid gap-1">
          Access duration in minutes
          <input
            name="minutes"
            className="field"
            type="number"
            min={5}
            max={1440}
            defaultValue={60}
            required
          />
        </label>
        <button
          className="btn-primary"
          disabled={busy || !view?.templates.length}
        >
          {dualLabel(mainnet ? "Review access and Mainnet fees" : "Grant access on Dual")}
        </button>
      </form>
      {review && <section className="panel grid max-w-xl gap-3 p-5" aria-labelledby="integration-fee-heading">
        <h2 id="integration-fee-heading" className="font-bold">Review Mainnet fees</h2>
        <p>{review.details.action === "grant" ? "Grant access to" : "Revoke access for"} {review.details.origin} for template {review.details.templateId}. The grant expires {new Date(review.details.expiresAt).toLocaleString()}.</p>
        <p><DualText>Your organization pays the real Dual network fee for this policy action. Creating the policy template may also incur a fee. Dual has not provided a price quote.</DualText></p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void act({...review.body, reviewDigest: review.details.digest})}>Approve Mainnet fees</button>
          <button type="button" className="btn-quiet" onClick={() => setReview(null)}>Cancel</button>
        </div>
      </section>}
      {message && <p role="status">{message}</p>}
      {key && (
        <div className="grid gap-2">
          <label htmlFor="integration-credential">Server credential</label>
          <input
            id="integration-credential"
            type="password"
            readOnly
            value={key}
            onFocus={(e) => e.currentTarget.select()}
            className="field"
            autoComplete="off"
          />
          <button
            type="button"
            className="btn-quiet justify-self-start"
            onClick={() =>
              void navigator.clipboard
                .writeText(key)
                .then(() => setMessage("Credential copied."))
                .catch(() =>
                  setMessage(
                    "Select the credential and copy it using your keyboard.",
                  ),
                )
            }
          >
            Copy server credential
          </button>
          <button
            type="button"
            className="btn-quiet justify-self-start"
            onClick={() => setKey("")}
          >
            Dismiss credential
          </button>
        </div>
      )}
      {!!view?.grants.length && (
        <section className="space-y-3">
          <h2 className="text-xl font-bold">Granted access</h2>
          {view.grants.map((g) => (
            <div key={g.id} className="panel grid gap-2 p-4">
              <strong>{g.origin}</strong>
              <span>
                {view.templates.find((t) => t.id === g.template_id)?.name ??
                  "Template unavailable"}{" "}
                · Expires {new Date(g.expires_at).toLocaleString()}
              </span>
              {g.revoke_requested ? <span>Access closed</span> : null}
              {g.object_id && (
                <a
                  className="underline justify-self-start"
                  target="_blank"
                  rel="noreferrer"
                  href={
                    (mainnet ? DUAL_MAINNET_ORIGIN : DUAL_SANDBOX_ORIGIN) + "/public/objects/" +
                    encodeURIComponent(g.object_id)
                  }
                ><DualText>
                  View Dual policy
                </DualText></a>
              )}
              {g.pending_key ? (
                <button
                  type="button"
                  className="btn-quiet justify-self-start"
                  disabled={busy}
                  onClick={() =>
                    void act({
                      action: "grant",
                      origin: g.origin,
                      templateId: g.template_id,
                      minutes: g.minutes,
                      requestKey: g.pending_key,
                    })
                  }
                ><DualText>
                  Check pending grant on Dual
                </DualText></button>
              ) : g.revoke_action ? (
                <a
                  className="underline justify-self-start"
                  target="_blank"
                  rel="noreferrer"
                  href={
                    (mainnet ? DUAL_MAINNET_ORIGIN : DUAL_SANDBOX_ORIGIN) + "/public/action-logs?id=" +
                    encodeURIComponent(g.revoke_action)
                  }
                >
                  View revocation receipt
                </a>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  className="btn-quiet justify-self-start"
                  onClick={() => void act({ action: "revoke", id: g.id })}
                >
                  {g.revoke_requested ? "Check revocation" : "Revoke access"}
                </button>
              )}
            </div>
          ))}
        </section>
      )}
    </main>
  );
}
