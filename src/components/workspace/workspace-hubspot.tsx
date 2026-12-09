"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { overview, Review } from "@/lib/hubspot/deals";
type View = Awaited<ReturnType<typeof overview>>;
const api = "/api/workspace/hubspot";
export function HubspotDeals() {
  const [view, setView] = useState<View | null>(null),
    [deal, setDeal] = useState(""),
    [contact, setContact] = useState(""),
    [template, setTemplate] = useState(""),
    [selected, setSelected] = useState<Review | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    async function read() {
      try {
        const response = await fetch(api, {
            signal: abort.signal,
            cache: "no-store",
          }),
          v = await response.json();
        if (!response.ok) throw new Error(v.error);
        if (!abort.signal.aborted) setView(v);
      } catch (e) {
        if (!abort.signal.aborted)
          setError(
            e instanceof Error ? e.message : "HubSpot could not be loaded.",
          );
      }
    }
    void read();
    return () => abort.abort();
  }, [refresh]);
  async function act(data: Record<string, unknown>) {
    setError("");
    setBusy(true);
    try {
      const res = await fetch(api, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(data),
        }),
        v = await res.json();
      if (!res.ok)
        throw new Error(v.error ?? "The action could not be confirmed.");
      if (data.action === "review") setSelected(v.review);
      else {
        setSelected(null);
      }
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "The action could not be confirmed.",
      );
    } finally {
      if (data.action !== "review") setRefresh((n) => n + 1);
      setBusy(false);
    }
  }
  const inputClasses = "mt-1 block w-full rounded-md border p-2";
  return (
    <main className="max-w-3xl space-y-5">
      <h1 className="text-2xl font-semibold">HubSpot deals</h1>
      {error && <p role="alert">{error}</p>}
      {view && !view.configured && (
        <p>To connect HubSpot, ask your installation administrator to link this workspace to its HubSpot account. Once connected, you can prepare an agreement from a deal.</p>
      )}
      {view?.configured && (
        <>
          <section className="well space-y-4 p-5">
            <h2 className="font-semibold">Prepare an agreement</h2>
            <p>
              Review one associated contact from HubSpot account {view.portal}{" "}
              before creating a draft.
            </p>
            <label className="block">
              Deal record ID
              <input
                className={inputClasses}
                disabled={busy}
                inputMode="numeric"
                value={deal}
                onChange={(e) => {
                  setDeal(e.target.value);
                  setSelected(null);
                }}
              />
            </label>
            <label className="block">
              Contact record ID
              <input
                className={inputClasses}
                disabled={busy}
                inputMode="numeric"
                value={contact}
                onChange={(e) => {
                  setContact(e.target.value);
                  setSelected(null);
                }}
              />
            </label>
            <label className="block">
              Agreement template
              <select
                disabled={busy}
                className={inputClasses}
                value={template}
                onChange={(e) => {
                  setTemplate(e.target.value);
                  setSelected(null);
                }}
              >
                <option value="">Choose a one-signer template</option>
                {view.templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} · {t.role}
                  </option>
                ))}
              </select>
            </label>
            <Button
              disabled={busy || !deal || !contact || !template}
              onClick={() => {
                setSelected(null);
                void act({ action: "review", deal, contact, template });
              }}
            >
              Review HubSpot records
            </Button>
            {selected && (
              <div className="space-y-2 border-t pt-3">
                <h3 className="font-semibold">{selected.dealName}</h3>
                <p>
                  Deal {selected.deal} · {selected.templateName}
                </p>
                <p>
                  {selected.role} · {selected.customer.name} &lt;
                  {selected.customer.email}&gt; · Contact {selected.contact}
                </p>
                <Button
                  disabled={busy}
                  onClick={() =>
                    act({
                      action: "draft",
                      deal: selected.deal,
                      contact: selected.contact,
                      template: selected.template,
                      digest: selected.digest,
                      confirm: true,
                    })
                  }
                >
                  Create reviewed draft
                </Button>
              </div>
            )}
          </section>
          <section className="well space-y-3 p-5">
            <h2 className="font-semibold">Linked deals</h2>
            {view.deals.length === 0 && (
              <p>No agreements have been prepared from this HubSpot account.</p>
            )}
            {view.deals.map((l) => (
              <div className="space-y-2 border-t pt-3" key={l.deal}>
                <h3 className="font-medium">
                  Deal {l.deal} ·{" "}
                  {l.state === "verified" ? "verified at last check" : l.state}
                </h3>
                <p>Contact {l.contact}</p>
                <Link
                  className="underline"
                  href={"/workspace/agreements/" + l.envelope}
                >
                  Open agreement
                </Link>{" "}
                {["completed", "confirming", "verified"].includes(l.state) && (
                  <Button
                    disabled={busy}
                    variant="outline"
                    onClick={() =>
                      act({ action: "writeback", deal: l.deal, confirm: true })
                    }
                  >
                    {l.state === "completed"
                      ? "Write verified completion to deal"
                      : "Check deal receipt"}
                  </Button>
                )}
                {l.reference && (
                  <details>
                    <summary>Expected completion reference and receipt</summary>
                    <Link
                      className="underline"
                      href={
                        "/verify/tenant?ref=" + encodeURIComponent(l.reference)
                      }
                    >
                      {l.reference}
                    </Link>
                    <pre className="whitespace-pre-wrap break-all text-xs">
                      {l.receipt}
                    </pre>
                  </details>
                )}
              </div>
            ))}
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setRefresh((n) => n + 1)}
            >
              Refresh linked deals
            </Button>
          </section>
        </>
      )}
    </main>
  );
}
