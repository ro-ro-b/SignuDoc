"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { preparePdf } from "@/app/workspace/(console)/issue/document-input";
import type { QuoteVersion } from "@/lib/document-usage/contracts";

export async function documentRequest<T>(
  workspaceId: string,
  query: Record<string, string>,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const params = new URLSearchParams({
    ...query,
    expectedWorkspaceId: workspaceId,
  });
  const response = await fetch(`/api/document-usage?${params}`, {
    credentials: "same-origin",
    cache: "no-store",
    signal,
    ...(body && {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, expectedWorkspaceId: workspaceId }),
    }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data)
    throw new Error(
      data?.error ??
        "The workspace could not confirm this request. Refresh and check the current record.",
    );
  return data;
}

export function quoteDate(date: string) {
  return new Intl.DateTimeFormat("en-AU", {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(new Date(date + "T00:00:00Z"));
}
export function amount(terms: QuoteVersion["terms"]) {
  return new Intl.NumberFormat("en-GB", {
    style: "currency",
    currency: terms.currency,
  }).format(terms.amountMinor / 100);
}
export function inclusions(terms: QuoteVersion["terms"]) {
  if (terms.includesGst && terms.includesFreight)
    return "including GST and freight";
  if (terms.includesGst) return "including GST, excluding freight";
  if (terms.includesFreight) return "including freight, excluding GST";
  return "excluding GST and freight";
}
export const fieldClass = "field-input mt-1 block w-full";
export function FileVersions({
  workspaceId,
  documentId,
  versions,
}: {
  workspaceId: string;
  documentId: string;
  versions: QuoteVersion[];
}) {
  return (
    <details className="rounded-xl border border-(--border) bg-(--paper) px-4 py-3 text-sm">
      <summary className="cursor-pointer font-semibold">
        Quote files and fingerprints ({versions.length})
      </summary>
      <ol className="mt-3 divide-y divide-(--border)">
        {versions.toReversed().map((v) => (
          <li key={v.version} className="space-y-1 py-3">
            <a
              className="font-semibold underline [overflow-wrap:anywhere]"
              href={`/api/document-usage/file?${new URLSearchParams({ expectedWorkspaceId: workspaceId, documentId, version: String(v.version) })}`}
            >
              Download version {v.version} · {v.filename}
            </a>
            <p>
              {amount(v.terms)} {inclusions(v.terms)} · Guaranteed by{" "}
              {quoteDate(v.terms.deliveryDate)}
            </p>
            <p>
              {v.byteLength.toLocaleString()} bytes · SHA-256{" "}
              <code className="break-all text-xs">{v.sha256}</code>
            </p>
          </li>
        ))}
      </ol>
    </details>
  );
}

export type QuoteInput = {
  file: { filename: string; contentBase64: string; sha256: string };
  terms: QuoteVersion["terms"];
};
export function QuoteForm({
  revision,
  children,
  onSave,
}: {
  revision: boolean;
  children?: ReactNode;
  onSave: (
    quote: QuoteInput,
    form: FormData,
    operationId: string,
  ) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const pending = useRef(false),
    operation = useRef("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const form = new FormData(event.currentTarget);
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const selected = form.get("file");
      if (!(selected instanceof File) || !selected.size)
        throw new Error("Choose a quote PDF.");
      const cost = String(form.get("cost")).trim();
      if (!/^\d+(\.\d{1,2})?$/.test(cost))
        throw new Error("Enter the quoted amount in dollars and cents.");
      const [whole, cents = ""] = cost.split(".");
      const amountMinor = Number(whole) * 100 + Number(cents.padEnd(2, "0"));
      if (!Number.isSafeInteger(amountMinor))
        throw new Error("Enter a valid quoted amount.");
      const { fileSha256, pdfBase64 } = await preparePdf(selected);
      if (!pdfBase64) throw new Error("The PDF could not be read.");
      operation.current ||= crypto.randomUUID();
      await onSave(
        {
          file: {
            filename: selected.name,
            contentBase64: pdfBase64,
            sha256: fileSha256,
          },
          terms: {
            currency: "AUD",
            amountMinor,
            deliveryDate: String(form.get("date")),
            includesFreight: form.get("freight") === "yes",
            includesGst: form.get("gst") === "yes",
          },
        },
        form,
        operation.current,
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "The workspace could not save this quote.",
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <form
      onSubmit={submit}
      onChange={() => {
        operation.current = "";
        setError("");
      }}
    >
      <fieldset disabled={busy} className="mt-3 grid gap-4 text-sm">
        {children}
        <label>
          {revision ? "Revised quote PDF" : "Original quote PDF"}{" "}
          <span className="text-(--secondary)">(up to 2 MiB)</span>
          <input
            type="file"
            name="file"
            required
            accept="application/pdf,.pdf"
            className={fieldClass}
          />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label>
            Quoted total (AUD)
            <input
              className={fieldClass}
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              name="cost"
              required
            />
          </label>
          <label>
            Guaranteed delivery date
            <input className={fieldClass} type="date" name="date" required />
          </label>
          {(
            [
              ["gst", "GST"],
              ["freight", "Freight"],
            ] as const
          ).map(([name, label]) => (
            <label key={name}>
              {label} in quoted total
              <select
                name={name}
                className={fieldClass}
                defaultValue=""
                required
              >
                <option value="" disabled>
                  Select
                </option>
                <option value="yes">Included</option>
                <option value="no">Excluded</option>
              </select>
            </label>
          ))}
        </div>
        <Button type="submit" className="justify-self-start">
          {busy
            ? "Saving quote…"
            : revision
              ? "Supply revised quote"
              : "Link original quote"}
        </Button>
      </fieldset>
      {error && (
        <p role="alert" className="notice notice-warning mt-3">
          {error}
        </p>
      )}
    </form>
  );
}
