import { queryMany, queryOne, type DbExecutor } from "../../db/connection.ts";
import type { ProviderNetwork } from "./access.ts";
import {
  isBillingCurrency,
  MAX_UNIT_MINOR,
  parseMinor,
  type BillingCurrency,
} from "./money.ts";

export const USAGE_KINDS = ["agreement_completed", "document_issued"] as const;
export type UsageKind = (typeof USAGE_KINDS)[number];

export const USAGE_LABELS: Record<UsageKind, string> = {
  agreement_completed: "Completed agreement",
  document_issued: "Issued document",
};

export type ProviderRateActionState =
  { ok: true } | { ok: false; problem: string };

export type ProviderRateSaveAction = (
  previous: ProviderRateActionState | null,
  form: FormData,
) => Promise<ProviderRateActionState>;

export type ProviderRate = {
  id: number;
  /** Null: the provider's default for clients without their own rate. */
  clientWorkspaceId: string | null;
  usageKind: UsageKind;
  currency: BillingCurrency;
  unitPriceMinor: number;
  /** The provider's own recorded cost per unit, or null when not known. */
  unitCostMinor: number | null;
  effectiveFrom: number;
  recordedAt: number;
};

/** Default rates and rates for billing-authorized clients, oldest first. */
export async function readProviderRates(
  db: DbExecutor,
  providerWorkspaceId: string,
  network: ProviderNetwork,
  billingClientWorkspaceIds: readonly string[],
): Promise<ProviderRate[]> {
  if (!billingClientWorkspaceIds.length) return [];
  const rows = await queryMany<ProviderRate>(
    db,
    `SELECT id::float8 AS id, client_workspace_id AS "clientWorkspaceId",
            usage_kind AS "usageKind", currency,
            unit_price_minor::float8 AS "unitPriceMinor",
            unit_cost_minor::float8 AS "unitCostMinor",
            effective_from::float8 AS "effectiveFrom",
            recorded_at::float8 AS "recordedAt"
     FROM public.provider_billing_rates
     WHERE provider_workspace_id = $1 AND network = $2
       AND public.provider_console_network() = $2
       AND (client_workspace_id IS NULL OR client_workspace_id = ANY($3::text[]))
     ORDER BY effective_from, id`,
    [providerWorkspaceId, network, billingClientWorkspaceIds],
  );
  return rows.filter((rate) => isBillingCurrency(rate.currency));
}

/**
 * The rate that applied to one usage item when it was confirmed: the client's
 * own rate if it has one in effect then, otherwise the provider's default.
 * Among rates in effect, the latest to start wins.
 */
export function effectiveRate(
  rates: readonly ProviderRate[],
  clientWorkspaceId: string,
  usageKind: UsageKind,
  at: number,
): ProviderRate | null {
  let own: ProviderRate | null = null;
  let fallback: ProviderRate | null = null;
  for (const rate of rates) {
    if (rate.usageKind !== usageKind || rate.effectiveFrom > at) continue;
    if (rate.clientWorkspaceId === clientWorkspaceId) {
      if (!own || later(rate, own)) own = rate;
    } else if (rate.clientWorkspaceId === null) {
      if (!fallback || later(rate, fallback)) fallback = rate;
    }
  }
  return own ?? fallback;
}

function later(a: ProviderRate, b: ProviderRate) {
  return (
    a.effectiveFrom > b.effectiveFrom ||
    (a.effectiveFrom === b.effectiveFrom && a.id > b.id)
  );
}

/** The rates in effect now, per client override and default, for display. */
export function currentRates(
  rates: readonly ProviderRate[],
  now: number,
): ProviderRate[] {
  const latest = new Map<string, ProviderRate>();
  for (const rate of rates) {
    if (rate.effectiveFrom > now) continue;
    const key = `${rate.clientWorkspaceId ?? ""}:${rate.usageKind}`;
    const prior = latest.get(key);
    if (!prior || later(rate, prior)) latest.set(key, rate);
  }
  return [...latest.values()];
}

export type RateInput = {
  clientWorkspaceId: string | null;
  usageKind: UsageKind;
  currency: BillingCurrency;
  unitPriceMinor: number;
  unitCostMinor: number | null;
  effectiveFrom: number;
};

/**
 * Check a rate change from a form or API body. Amounts are decimal strings
 * with at most two places ("12.50"); they are never parsed as floats. A rate
 * cannot start before the moment it is recorded, so a statement for usage
 * already confirmed keeps the rate that applied then.
 */
export function parseRateInput(
  body: Record<string, unknown>,
  now: number,
): { ok: true; rate: RateInput } | { ok: false; problem: string } {
  const usageKind = body.usageKind;
  if (usageKind !== "agreement_completed" && usageKind !== "document_issued")
    return { ok: false, problem: "Choose what the rate applies to." };
  if (!isBillingCurrency(body.currency))
    return { ok: false, problem: "Choose a supported currency." };
  const unitPriceMinor = parseMinor(body.unitPrice);
  if (unitPriceMinor === null)
    return {
      ok: false,
      problem:
        "Enter a price from 0.00 to 1,000,000.00 with at most two decimals.",
    };
  const costText =
    typeof body.unitCost === "string" ? body.unitCost.trim() : body.unitCost;
  const unitCostMinor =
    costText === undefined || costText === null || costText === ""
      ? null
      : parseMinor(costText);
  if (
    unitCostMinor === null &&
    costText !== undefined &&
    costText !== null &&
    costText !== ""
  )
    return {
      ok: false,
      problem:
        "Enter a known unit cost with at most two decimals, or leave it empty.",
    };
  const client = body.clientWorkspaceId;
  if (
    client !== null &&
    client !== undefined &&
    (typeof client !== "string" || !client)
  )
    return { ok: false, problem: "Choose a client or the default rate." };
  const effectiveFrom =
    body.effectiveFrom === undefined ||
    body.effectiveFrom === null ||
    body.effectiveFrom === ""
      ? now
      : typeof body.effectiveFrom === "number"
        ? body.effectiveFrom
        : Number.NaN;
  if (!Number.isSafeInteger(effectiveFrom) || effectiveFrom < now)
    return {
      ok: false,
      problem: "A rate can start now or later, not earlier.",
    };
  if (unitPriceMinor > MAX_UNIT_MINOR || (unitCostMinor ?? 0) > MAX_UNIT_MINOR)
    return { ok: false, problem: "The amount is too large." };
  return {
    ok: true,
    rate: {
      clientWorkspaceId: typeof client === "string" ? client : null,
      usageKind,
      currency: body.currency,
      unitPriceMinor,
      unitCostMinor,
      effectiveFrom,
    },
  };
}

export class RateRecordError extends Error {}

/**
 * Append a rate for a provider whose Provider Console authority the caller
 * re-resolved for this request. The client must be one of that authority's
 * current billing-authorized clients, verified in this same transaction. A
 * default also requires current billing consent. The provider and
 * network come only from that authority, never from the request body.
 */
export async function recordProviderRate(
  db: DbExecutor,
  authority: {
    providerWorkspaceId: string;
    network: ProviderNetwork;
    verifiedClientWorkspaceIds: ReadonlySet<string>;
    recordedBy: string;
  },
  rate: RateInput,
  now: number,
): Promise<ProviderRate> {
  if (!authority.verifiedClientWorkspaceIds.size)
    throw new RateRecordError("No client has granted billing access.");
  if (
    rate.clientWorkspaceId !== null &&
    !authority.verifiedClientWorkspaceIds.has(rate.clientWorkspaceId)
  )
    throw new RateRecordError("This client has no current billing grant.");
  if (rate.effectiveFrom < now)
    throw new RateRecordError("A rate can start now or later, not earlier.");
  const row = await queryOne<ProviderRate>(
    db,
    `INSERT INTO public.provider_billing_rates (
       provider_workspace_id, network, client_workspace_id, usage_kind, currency,
       unit_price_minor, unit_cost_minor, effective_from, recorded_at, recorded_by
     )
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
     WHERE public.provider_console_network() = $2
     ON CONFLICT DO NOTHING
     RETURNING id::float8 AS id, client_workspace_id AS "clientWorkspaceId",
               usage_kind AS "usageKind", currency,
               unit_price_minor::float8 AS "unitPriceMinor",
               unit_cost_minor::float8 AS "unitCostMinor",
               effective_from::float8 AS "effectiveFrom",
               recorded_at::float8 AS "recordedAt"`,
    [
      authority.providerWorkspaceId,
      authority.network,
      rate.clientWorkspaceId,
      rate.usageKind,
      rate.currency,
      rate.unitPriceMinor,
      rate.unitCostMinor,
      rate.effectiveFrom,
      now,
      authority.recordedBy,
    ],
  );
  if (!row)
    throw new RateRecordError(
      "A rate for this client and usage already starts at that moment, or this installation serves a different network.",
    );
  return row;
}
