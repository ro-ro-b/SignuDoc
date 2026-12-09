"use client";

import { useActionState, useId, useState } from "react";
import { BILLING_CURRENCIES } from "@/lib/managed-provider/operations/money";
import type {
  ProviderRateActionState,
  ProviderRateSaveAction,
  UsageKind,
} from "@/lib/managed-provider/operations/rates";

export function ProviderRateForm({
  clients,
  saveRateAction,
  usageOptions,
}: {
  clients: ReadonlyArray<{ workspaceId: string; name: string }>;
  saveRateAction: ProviderRateSaveAction;
  usageOptions: ReadonlyArray<{ kind: UsageKind; label: string }>;
}) {
  const [result, action, pending] = useActionState<
    ProviderRateActionState | null,
    FormData
  >(saveRateAction, null);
  const [client, setClient] = useState("");
  const [usage, setUsage] = useState("");
  const [currency, setCurrency] = useState("AUD");
  const [price, setPrice] = useState("");
  const [cost, setCost] = useState("");
  const helpId = useId();

  return (
    <form
      action={action}
      aria-busy={pending}
      className="well space-y-3 px-4 py-4"
    >
      <h5 className="text-sm font-bold text-(--fg)">Set a rate</h5>
      <p className="text-sm leading-6 text-(--secondary)" id={helpId}>
        The rate applies from the time it is saved. Enter amounts with up to two
        decimal places. Leave unit cost empty if it is unknown.
      </p>
      <fieldset
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
        disabled={pending}
      >
        <legend className="sr-only">Rate details</legend>
        <label className="space-y-1 text-sm font-semibold text-(--secondary)">
          <span className="block">Applies to</span>
          <select
            className="field-input"
            name="clientWorkspaceId"
            onChange={(event) => setClient(event.target.value)}
            value={client}
          >
            <option value="">Provider default</option>
            {clients.map(({ workspaceId, name }) => (
              <option key={workspaceId} value={workspaceId}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-sm font-semibold text-(--secondary)">
          <span className="block">Usage</span>
          <select
            className="field-input"
            name="usageKind"
            onChange={(event) => setUsage(event.target.value)}
            required
            value={usage}
          >
            <option disabled value="">
              Choose usage
            </option>
            {usageOptions.map(({ kind, label }) => (
              <option key={kind} value={kind}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-sm font-semibold text-(--secondary)">
          <span className="block">Currency</span>
          <select
            className="field-input"
            name="currency"
            onChange={(event) => setCurrency(event.target.value)}
            value={currency}
          >
            {BILLING_CURRENCIES.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-sm font-semibold text-(--secondary)">
          <span className="block">Unit price</span>
          <input
            aria-describedby={helpId}
            className="field-input"
            inputMode="decimal"
            maxLength={10}
            name="unitPrice"
            onChange={(event) => setPrice(event.target.value)}
            required
            type="text"
            value={price}
          />
        </label>
        <label className="space-y-1 text-sm font-semibold text-(--secondary)">
          <span className="block">Unit cost (optional)</span>
          <input
            aria-describedby={helpId}
            className="field-input"
            inputMode="decimal"
            maxLength={10}
            name="unitCost"
            onChange={(event) => setCost(event.target.value)}
            type="text"
            value={cost}
          />
        </label>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn-primary" disabled={pending} type="submit">
          {pending ? "Saving rate…" : "Save rate"}
        </button>
        <p
          aria-live="polite"
          className={`text-sm ${result?.ok === false ? "text-(--danger)" : "text-(--secondary)"}`}
        >
          {!pending && result
            ? result.ok
              ? "Rate saved."
              : result.problem
            : ""}
        </p>
      </div>
    </form>
  );
}
