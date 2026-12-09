"use client";

import { ArrowLeft, FileText, Plus, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  useIsWorkspaceOwner,
  useMainnetSigning,
} from "@/components/workspace/workspace-ui";
import { sampleQuote } from "@/lib/quote-demo/terms";

type QuoteLine = { key: number; description: string; amount: string };

const amountPattern = "(0|[1-9][0-9]{0,6})(\\.[0-9]{1,2})?";
const decimalAmount = new RegExp(`^${amountPattern}$`);
const aud = new Intl.NumberFormat("en-AU", {
  maximumFractionDigits: 2,
  minimumFractionDigits: 2,
});
const formatAmount = (cents: number) => `A$${aud.format(cents / 100)}`;

function amountInCents(input: string) {
  const trimmed = input.trim();
  if (!decimalAmount.test(trimmed)) return null;
  const [whole, fraction = ""] = trimmed.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

export function WorkspaceQuoteDraft() {
  const router = useRouter();
  const owner = useIsWorkspaceOwner();
  const mainnet = useMainnetSigning();
  const requestPending = useRef(false);
  const nextLineKey = useRef(1);
  const [reference, setReference] = useState("");
  const [seller, setSeller] = useState("");
  const [customer, setCustomer] = useState("");
  const [notes, setNotes] = useState("");
  const [guestName, setGuestName] = useState("");
  const [guestEmail, setGuestEmail] = useState("");
  const [lines, setLines] = useState<QuoteLine[]>([
    { key: 0, description: "", amount: "" },
  ]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const amounts = lines.map(({ amount }) => amountInCents(amount));
  const total = amounts.every((amount) => amount !== null)
    ? amounts.reduce((sum, amount) => sum + amount, 0)
    : null;

  function updateLine(
    key: number,
    field: "description" | "amount",
    value: string,
  ) {
    setLines((current) =>
      current.map((line) =>
        line.key === key ? { ...line, [field]: value } : line,
      ),
    );
  }

  function addLine() {
    const key = nextLineKey.current++;
    setLines((current) => [...current, { key, description: "", amount: "" }]);
  }

  function loadDemo() {
    setReference(sampleQuote.reference);
    setSeller(sampleQuote.sender);
    setCustomer(sampleQuote.recipient);
    setNotes("Fictional service quote for the SignuDoc Sandbox demo.");
    setGuestName("Banksia Demo Guest");
    setGuestEmail("signer@banksia.example");
    setLines(
      sampleQuote.items.map((item) => ({
        key: nextLineKey.current++,
        description: item.label,
        amount: item.amount.slice(2).replaceAll(",", ""),
      })),
    );
    setError("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (requestPending.current) return;

    const body = new FormData(event.currentTarget);
    requestPending.current = true;
    setBusy(true);
    setError("");
    let saved = false;
    const uncertain =
      "We couldn’t confirm the save. Check Prepare & send for the draft before trying again.";

    try {
      const response = await fetch("/api/workspace/agreements/quote", {
        body,
        cache: "no-store",
        method: "POST",
      });
      const result = (await response.json().catch(() => null)) as {
        envelopeId?: string;
        error?: string;
      } | null;
      if (!response.ok || !result?.envelopeId) {
        setError(
          response.status >= 500 || response.ok
            ? uncertain
            : (result?.error ??
                "The draft couldn’t be saved. Check the quote details and try again."),
        );
        return;
      }
      saved = true;
      router.push(
        `/workspace/agreements/${encodeURIComponent(result.envelopeId)}`,
      );
    } catch {
      setError(uncertain);
    } finally {
      if (!saved) {
        requestPending.current = false;
        setBusy(false);
      }
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link href="/workspace/agreements" className="btn-quiet">
          <ArrowLeft aria-hidden="true" className="size-4" /> Prepare &amp; send
        </Link>
        <Link href="/workspace/agreements/library" className="btn-quiet">Browse pre-built agreements</Link>
      </div>
      <header className="space-y-2">
        <h1 className="text-3xl font-extrabold tracking-tight">
          Create without a PDF
        </h1>
        <p className="text-sm text-(--secondary)">
          Enter your quote details and SignuDoc generates the PDF for you.
        </p>
      </header>
      {owner ? (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <form
            className="panel space-y-5 p-5 sm:p-7"
            onSubmit={(event) => void save(event)}
          >
            <fieldset className="space-y-5" disabled={busy}>
              <legend className="sr-only">Quote and signer information</legend>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-lg font-bold">Quote details</h2>
                {!mainnet && (
                  <Button type="button" variant="outline" onClick={loadDemo}>
                    Load QS-1048 demo
                  </Button>
                )}
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="grid gap-1.5 text-sm font-semibold">
                  Quote reference
                  <input
                    className="field-input"
                    name="reference"
                    value={reference}
                    onChange={(event) => setReference(event.target.value)}
                    maxLength={32}
                    placeholder="e.g. QS-1048"
                    required
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-semibold">
                  Your business
                  <input
                    className="field-input"
                    name="seller"
                    value={seller}
                    autoComplete="organization"
                    onChange={(event) => setSeller(event.target.value)}
                    maxLength={80}
                    required
                  />
                </label>
                <label className="grid gap-1.5 text-sm font-semibold sm:col-span-2">
                  Customer
                  <input
                    className="field-input"
                    name="customer"
                    value={customer}
                    onChange={(event) => setCustomer(event.target.value)}
                    maxLength={80}
                    required
                  />
                </label>
              </div>
              <section className="space-y-3" aria-labelledby="quote-items">
                <h3 id="quote-items" className="text-sm font-bold">
                  Line items
                </h3>
                {lines.map((line, index) => (
                  <div
                    key={line.key}
                    className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_8rem_auto] sm:items-end"
                  >
                    <label className="grid gap-1.5 text-sm">
                      Description{" "}
                      <span className="sr-only">for item {index + 1}</span>
                      <input
                        className="field-input"
                        name="itemDescription"
                        value={line.description}
                        onChange={(event) =>
                          updateLine(
                            line.key,
                            "description",
                            event.target.value,
                          )
                        }
                        maxLength={120}
                        required
                      />
                    </label>
                    <label className="grid gap-1.5 text-sm">
                      Amount (AUD){" "}
                      <span className="sr-only">for item {index + 1}</span>
                      <input
                        className="field-input"
                        name="itemAmount"
                        value={line.amount}
                        onChange={(event) =>
                          updateLine(line.key, "amount", event.target.value)
                        }
                        inputMode="decimal"
                        pattern={amountPattern}
                        maxLength={10}
                        placeholder="0.00"
                        required
                      />
                    </label>
                    <Button
                      type="button"
                      variant="outline"
                      aria-label={`Remove item ${index + 1}`}
                      disabled={lines.length === 1}
                      onClick={() =>
                        setLines((current) =>
                          current.filter(({ key }) => key !== line.key),
                        )
                      }
                    >
                      <X aria-hidden="true" />
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  disabled={lines.length === 12}
                  onClick={addLine}
                >
                  <Plus aria-hidden="true" /> Add line item
                </Button>
              </section>
              <label className="grid gap-1.5 text-sm font-semibold">
                Notes or terms <span className="sr-only">(optional)</span>
                <textarea
                  className="field-input min-h-24"
                  name="notes"
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  maxLength={500}
                  placeholder="Optional"
                />
              </label>
              <section className="space-y-3" aria-labelledby="quote-signer">
                <h3 id="quote-signer" className="text-sm font-bold">
                  Signer
                </h3>
                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="grid gap-1.5 text-sm">
                    Full name
                    <input
                      className="field-input"
                      name="guestName"
                      value={guestName}
                      onChange={(event) => setGuestName(event.target.value)}
                      maxLength={120}
                      required
                    />
                  </label>
                  <label className="grid gap-1.5 text-sm">
                    Email address
                    <input
                      className="field-input"
                      name="guestEmail"
                      value={guestEmail}
                      onChange={(event) => setGuestEmail(event.target.value)}
                      maxLength={320}
                      type="email"
                      required
                    />
                  </label>
                </div>
              </section>
              <Button type="submit">
                {busy ? "Saving draft…" : "Save draft"}
              </Button>
            </fieldset>
            {error && (
              <p className="notice notice-danger" role="alert">
                {error}
              </p>
            )}
          </form>

          <section
            aria-labelledby="quote-preview"
            className="panel space-y-4 p-5 sm:p-7 lg:sticky lg:top-24"
          >
            <h2
              id="quote-preview"
              className="flex items-center gap-2 text-lg font-bold"
            >
              <FileText
                aria-hidden="true"
                className="size-5 text-(--accent-ink)"
              />{" "}
              Quote preview
            </h2>
            <div className="space-y-4 rounded-2xl border border-(--border) p-4 sm:p-5">
              <div>
                <p className="break-words text-lg font-bold">
                  Quote{reference.trim() ? ` ${reference.trim()}` : ""}
                </p>
                <p className="mt-1 break-words text-sm text-(--secondary)">
                  {seller.trim() || "Your business"} →{" "}
                  {customer.trim() || "Customer"}
                </p>
              </div>
              <ul className="divide-y divide-(--border) border-y border-(--border)">
                {lines.map(({ key, description }, index) => (
                  <li
                    key={key}
                    className="flex justify-between gap-3 py-2 text-sm"
                  >
                    <span className="min-w-0 break-words">
                      {description.trim() || `Item ${index + 1}`}
                    </span>
                    <span className="shrink-0 tabular-nums">
                      {amounts[index] == null
                        ? "—"
                        : formatAmount(amounts[index])}
                    </span>
                  </li>
                ))}
              </ul>
              <p
                role="status"
                aria-atomic="true"
                className="flex justify-between gap-3 font-bold"
              >
                <span>Total</span>
                <span className="tabular-nums">
                  {total === null ? "—" : formatAmount(total)}
                </span>
              </p>
              {notes.trim() && (
                <p className="whitespace-pre-wrap break-words text-sm text-(--secondary)">
                  {notes.trim()}
                </p>
              )}
            </div>
            <p className="text-sm text-(--secondary)">
              Review the generated PDF and signing field after saving.
            </p>
          </section>
        </div>
      ) : (
        <p className="panel p-6 text-sm">
          The workspace owner can create document drafts.
        </p>
      )}
    </div>
  );
}
