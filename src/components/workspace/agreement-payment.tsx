"use client";

import { DualText } from "@/components/layout/dual-wordmark";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
type Receipt = {
  objectId: string;
  actionId: string;
  stateHash: string;
  changeId: string;
};
type Payment = {
  amount: number;
  currency: string;
  position?: number;
  state: "awaiting_checkout" | "unpaid" | "awaiting_receipt" | "paid";
  receipt?: Receipt;
  providerReceiptSha256?: string;
  sealedSha256?: string;
  reference?: string;
  completion?: string;
};
const status: Record<Payment["state"], string> = {
  awaiting_checkout: "Awaiting checkout after signing",
  unpaid: "Payment pending",
  awaiting_receipt:
    "Stripe received the test payment. The workspace owner can now record the Dual receipt.",
  paid: "Test payment verified on Dual",
};
const amountText = (p: Payment) =>
  new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: p.currency.toUpperCase(),
  }).format(p.amount / 100);
function Display({ p }: { p: Payment }) {
  return (
    <div className="space-y-1">
      <p>
        <strong>
          {amountText(p)} {p.currency.toUpperCase()}
        </strong>
        {p.position ? " · Signer " + p.position : ""}
      </p>
      <p>{status[p.state]}</p>
      {p.receipt && (
        <details>
          <summary>Verified payment receipt</summary>
          {p.reference && (
            <Link
              className="underline"
              href={"/verify/tenant?ref=" + encodeURIComponent(p.reference)}
            >
              Verify signed agreement {p.reference}
            </Link>
          )}
          <p className="break-all text-xs">
            Agreement completion {p.completion}
          </p>
          <p className="break-all text-xs">
            Payment state change {p.receipt.changeId} · {p.receipt.stateHash}
          </p>
          <p className="break-all text-xs"><DualText>
            Dual object </DualText>{p.receipt.objectId} · Action {p.receipt.actionId}
          </p>
          <p className="break-all text-xs">
            Provider receipt SHA-256 {p.providerReceiptSha256}
          </p>
          <p className="break-all text-xs">
            Sealed PDF SHA-256 {p.sealedSha256}
          </p>
        </details>
      )}
    </div>
  );
}
export function AgreementPayment({ id, edit, onTermsSaved }: { id: string; edit: boolean; onTermsSaved?: () => void }) {
  const path = "/api/workspace/agreements/" + id + "/payment";
  const [result, setResult] = useState<{
      enabled: boolean;
      payment?: Payment | null;
      draft?: {
        digest: string;
        title: string;
        sourceSha256: string;
        payers: { id: string; position: number; name: string; email: string }[];
      } | null;
    } | null>(null),
    [error, setError] = useState(""),
    [amount, setAmount] = useState(""),
    [currency, setCurrency] = useState("usd"),
    [position, setPosition] = useState("1"),
    [busy, setBusy] = useState(false),
    [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const ac = new AbortController();
    async function read() {
      try {
        const r = await fetch(path, { cache: "no-store", signal: ac.signal }),
          v = await r.json();
        if (!r.ok) throw new Error(v.error);
        if (!ac.signal.aborted) {
          setResult(v);
          setError("");
        }
      } catch (e) {
        if (!ac.signal.aborted) {
          setError(
            e instanceof Error ? e.message : "Payment could not be checked.",
          );
          setResult(null);
        }
      }
    }
    void read();
    return () => ac.abort();
  }, [path, refresh]);
  async function act(receipt: boolean) {
    setBusy(true);
    setError("");
    try {
      const r = await fetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            receipt
              ? { action: "receipt", confirm: true }
              : {
                  action: "terms",
                  amount: Number(amount),
                  position: Number(position),
                  digest: result?.draft?.digest,
                  payerId: result?.draft?.payers.find(
                    (g) => g.position === Number(position),
                  )?.id,
                  currency,
                  confirm: true,
                },
          ),
        }),
        v = await r.json();
      if (!r.ok) throw new Error(v.error);
      if (!receipt) onTermsSaved?.();
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Payment could not be confirmed.",
      );
    } finally {
      setBusy(false);
    }
  }
  if (!error && (!result?.enabled || (!edit && !result.payment))) return null;
  return (
    <section className="well space-y-3 p-5">
      <h2 className="font-semibold">Test payment</h2>
      {error && <p role="alert">{error}</p>}
      {result?.payment && <Display p={result.payment} />}
      {edit && result?.draft && (
        <>
          <p>
            The named signer pays in Stripe test mode after the agreement is
            signed and sealed.
          </p>
          <details>
            <summary>Reviewed document · {result.draft.title}</summary>
            <p className="break-all text-xs">
              Source PDF SHA-256 {result.draft.sourceSha256}
            </p>
          </details>
          <label className="block">
            Amount in minor units (100 = 1.00)
            <input
              className="block rounded border p-2"
              inputMode="numeric"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </label>
          <label className="block">
            Currency{" "}
            <select
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
            >
              {["usd", "aud", "gbp", "eur"].map((x) => (
                <option key={x} value={x}>
                  {x.toUpperCase()}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            Payer{" "}
            <select
              value={position}
              onChange={(e) => setPosition(e.target.value)}
            >
              {result.draft.payers.map((g) => (
                <option key={g.position} value={g.position}>
                  {g.name} · {g.email}
                </option>
              ))}
            </select>
          </label>
          <Button
            disabled={busy || !/^\d+$/.test(amount) || Number(amount) < 100}
            onClick={() => act(false)}
          >
            Save payment terms
          </Button>
        </>
      )}
      {result?.payment?.state === "awaiting_receipt" && (
        <Button disabled={busy} onClick={() => act(true)}><DualText>
          Record verified payment on Dual
        </DualText></Button>
      )}
      <Button
        variant="outline"
        disabled={busy}
        onClick={() => setRefresh((n) => n + 1)}
      >
        Check payment
      </Button>
    </section>
  );
}
export function GuestPayment({ id }: { id: string }) {
  const path = "/api/payments/" + encodeURIComponent(id),
    [p, setP] = useState<Payment | null>(null),
    [err, setErr] = useState(""),
    [busy, setBusy] = useState(false),
    [n, setN] = useState(0);
  useEffect(() => {
    const ac = new AbortController();
    async function read() {
      try {
        const r = await fetch(path, { cache: "no-store", signal: ac.signal }),
          v = await r.json();
        if (!r.ok) throw new Error(v.error);
        if (!ac.signal.aborted) {
          setP(v);
          setErr("");
        }
      } catch (e) {
        if (!ac.signal.aborted) {
          setP(null);
          setErr(e instanceof Error ? e.message : "Unable to verify payment.");
        }
      }
    }
    void read();
    return () => ac.abort();
  }, [path, n]);
  async function pay() {
    setBusy(true);
    setErr("");
    try {
      const r = await fetch(path, { method: "POST" }),
        v = await r.json();
      if (!r.ok) throw new Error(v.error);
      window.location.assign(v.url);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Checkout could not be opened.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="panel mx-auto my-10 max-w-lg space-y-4 p-6">
      <h1 className="text-2xl font-semibold">Agreement payment</h1>
      {p && (
        <>
          <Display p={p} />
          <p>
            The signed document and its delivery remain available independently
            of this test payment.
          </p>
          {["unpaid", "awaiting_checkout"].includes(p.state) && (
            <Button disabled={busy} onClick={pay}>
              Open Stripe test checkout
            </Button>
          )}
        </>
      )}
      {err && (
        <p role="alert">
          {err} If your verification expired, open your original signing
          invitation to request a payment access code.
        </p>
      )}
      <Button
        disabled={busy}
        variant="outline"
        onClick={() => setN((x) => x + 1)}
      >
        Check payment status
      </Button>
    </main>
  );
}
