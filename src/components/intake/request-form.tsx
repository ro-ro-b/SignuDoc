"use client";
import { useEffect, useState } from "react";
export function RequestForm({ token }: { token: string }) {
  const [form, setForm] = useState<{ title: string; expiresAt: number } | null>(
      null,
    ),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [received, setReceived] = useState(false);
  const api = "/api/intake/" + encodeURIComponent(token);
  useEffect(() => {
    const abort = new AbortController();
    fetch(api, { cache: "no-store", signal: abort.signal })
      .then(async (r) => {
        if (!r.ok) throw Error("This request form is unavailable.");
        setForm(await r.json());
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [api]);
  if (received)
    return (
      <section className="panel space-y-3 p-6" role="status">
        <h1 className="text-2xl font-bold">Request received</h1>
        <p>
          The sender will review your request and contact you if an agreement is
          ready to sign.
        </p>
      </section>
    );
  if (!form)
    return <p role="status">{error || "Checking this request form…"}</p>;
  return (
    <form
      className="panel space-y-5 p-6"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const data = new FormData(e.currentTarget);
        setError("");
        setBusy(true);
        try {
          const key = "intake-submit:" + token,
            requestKey = sessionStorage.getItem(key) ?? crypto.randomUUID();
          sessionStorage.setItem(key, requestKey);
          const r = await fetch(api, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: data.get("name"),
              email: data.get("email"),
              application: data.get("application"),
              requestKey,
            }),
          });
          const result = await r.json();
          if (!r.ok)
            throw Error(result.error ?? "Your request could not be confirmed.");
          sessionStorage.removeItem(key);
          setReceived(true);
        } catch (e) {
          setError(
            e instanceof Error
              ? e.message
              : "Your request could not be confirmed.",
          );
        } finally {
          setBusy(false);
        }
      }}
    >
      <h1 className="text-2xl font-bold">{form.title}</h1>
      <p>
        Ask the sender to prepare an agreement for your review. Requests close{" "}
        {new Date(form.expiresAt).toLocaleDateString()}.
      </p>
      <label className="block">
        Your name
        <input
          autoComplete="name"
          className="field-input"
          name="name"
          required
          maxLength={100}
        />
      </label>
      <label className="block">
        Your email
        <input
          autoComplete="email"
          className="field-input"
          name="email"
          type="email"
          required
          maxLength={320}
        />
      </label>
      <label className="block">
        What are you requesting?
        <textarea
          className="field-input min-h-24"
          name="application"
          required
          maxLength={1500}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <button className="btn-primary" disabled={busy}>
        {busy ? "Submitting…" : "Submit request"}
      </button>
    </form>
  );
}
