import type { ProviderNetwork } from "./access.ts";
import type { FeeReadback } from "./fees.ts";
import {
  addMinor,
  marginBasisPoints,
  multiplyMinor,
  type BillingCurrency,
} from "./money.ts";
import { effectiveRate, type ProviderRate, type UsageKind } from "./rates.ts";
import type { PendingUsage, StatementPeriod, UsageItem } from "./usage.ts";

/**
 * reconciled: Dual's own receipt for this exact action states its fee, and the
 * account that paid it is the one the client's journal expects.
 * pending: no exact readback yet; the fee is unknown and is not counted.
 * mismatch: a readback exists but names a different account; not counted.
 */
export type FeeStatus = "reconciled" | "pending" | "mismatch";

export type TracedAction = {
  actionId: string;
  step: string;
  status: FeeStatus;
  /** Exact DUAL base units, only when reconciled. */
  feeWei: string | null;
};

export type StatementItem = Pick<
  UsageItem,
  | "key"
  | "itemId"
  | "usageKind"
  | "clientWorkspaceId"
  | "label"
  | "handle"
  | "usedAt"
> & { actions: TracedAction[] };

export type FeeSummary = {
  reconciledWei: string;
  reconciled: number;
  pending: number;
  mismatch: number;
};

export type StatementLine = {
  clientWorkspaceId: string;
  clientName: string;
  usageKind: UsageKind;
  rate: ProviderRate | null;
  quantity: number;
  chargeMinor: number | null;
  costMinor: number | null;
  marginMinor: number | null;
  marginBps: number | null;
  marginNote: string;
  fees: FeeSummary;
  items: StatementItem[];
};

export type CurrencyTotal = {
  currency: BillingCurrency;
  quantity: number;
  chargeMinor: number;
  costMinor: number | null;
  marginMinor: number | null;
  marginBps: number | null;
  note: string | null;
};

export type Statement = {
  period: StatementPeriod;
  network: ProviderNetwork;
  clients: Array<{ workspaceId: string; name: string }>;
  lines: StatementLine[];
  totals: CurrencyTotal[];
  unratedQuantity: number;
  pending: PendingUsage[];
  fees: FeeSummary;
  /** Repeated usage rows and action IDs that were counted only once. */
  duplicates: { items: number; actions: number };
};

function emptyFees(): FeeSummary {
  return { reconciledWei: "0", reconciled: 0, pending: 0, mismatch: 0 };
}

function addFees(total: FeeSummary, action: TracedAction) {
  total[action.status] += 1;
  if (action.feeWei !== null)
    total.reconciledWei = (
      BigInt(total.reconciledWei) + BigInt(action.feeWei)
    ).toString();
}

export function traceAction(
  action: UsageItem["actions"][number],
  fees: ReadonlyMap<string, FeeReadback>,
): TracedAction {
  const fee = fees.get(action.actionId);
  const base = { actionId: action.actionId, step: action.step };
  if (!fee) return { ...base, status: "pending", feeWei: null };
  if (!action.expectedAccount || fee.account !== action.expectedAccount)
    return { ...base, status: "mismatch", feeWei: null };
  return { ...base, status: "reconciled", feeWei: fee.feeWei };
}

function marginOf(
  network: ProviderNetwork,
  line: Pick<StatementLine, "rate" | "chargeMinor" | "costMinor" | "fees">,
): Pick<StatementLine, "marginMinor" | "marginBps" | "marginNote"> {
  const none = { marginMinor: null, marginBps: null };
  if (!line.rate || line.chargeMinor === null)
    return { ...none, marginNote: "No rate is set, so there is no charge." };
  if (line.costMinor === null)
    return {
      ...none,
      marginNote: "No unit cost is recorded, so no margin is shown.",
    };
  if (
    network === "mainnet" &&
    (line.fees.pending > 0 ||
      line.fees.mismatch > 0 ||
      BigInt(line.fees.reconciledWei) > BigInt(0))
  )
    return {
      ...none,
      marginNote: `Mainnet Dual fees are known only in DUAL. No settlement value in ${line.rate.currency} is recorded for them, so no margin is shown.`,
    };
  const marginMinor = line.chargeMinor - line.costMinor;
  return {
    marginMinor,
    marginBps: marginBasisPoints(marginMinor, line.chargeMinor),
    marginNote:
      network === "sandbox"
        ? "Charge less the recorded unit cost. Sandbox Dual fees are test DUAL with no monetary value and are not part of the cost."
        : "Charge less the recorded unit cost. These items carried no Dual fee.",
  };
}

/**
 * The statement for one period. Pure: the same usage, rates and fee readbacks
 * always give the same lines, so a replayed or repeated read cannot change
 * it. Usage keys and action IDs are counted once each.
 */
export function buildStatement(input: {
  period: StatementPeriod;
  network: ProviderNetwork;
  clients: ReadonlyArray<{ workspaceId: string; name: string }>;
  usage: readonly UsageItem[];
  pending: readonly PendingUsage[];
  rates: readonly ProviderRate[];
  fees: ReadonlyMap<string, FeeReadback>;
}): Statement {
  const names = new Map(input.clients.map((c) => [c.workspaceId, c.name]));
  const seenItems = new Set<string>();
  const seenActions = new Set<string>();
  const duplicates = { items: 0, actions: 0 };
  const lines = new Map<string, StatementLine>();
  const fees = emptyFees();
  let unratedQuantity = 0;

  const ordered = [...input.usage].sort(
    (a, b) => a.usedAt - b.usedAt || a.key.localeCompare(b.key),
  );
  for (const usage of ordered) {
    const clientName = names.get(usage.clientWorkspaceId);
    if (clientName === undefined) continue;
    if (usage.usedAt < input.period.start || usage.usedAt >= input.period.end)
      continue;
    if (seenItems.has(usage.key)) {
      duplicates.items += 1;
      continue;
    }
    seenItems.add(usage.key);
    const actions: TracedAction[] = [];
    for (const action of usage.actions) {
      if (seenActions.has(action.actionId)) {
        duplicates.actions += 1;
        continue;
      }
      seenActions.add(action.actionId);
      actions.push(traceAction(action, input.fees));
    }
    const rate = effectiveRate(
      input.rates,
      usage.clientWorkspaceId,
      usage.usageKind,
      usage.usedAt,
    );
    if (!rate) unratedQuantity += 1;
    const key = `${usage.clientWorkspaceId}\u0000${usage.usageKind}\u0000${rate?.id ?? "none"}`;
    let line = lines.get(key);
    if (!line) {
      line = {
        clientWorkspaceId: usage.clientWorkspaceId,
        clientName,
        usageKind: usage.usageKind,
        rate,
        quantity: 0,
        chargeMinor: null,
        costMinor: null,
        marginMinor: null,
        marginBps: null,
        marginNote: "",
        fees: emptyFees(),
        items: [],
      };
      lines.set(key, line);
    }
    line.quantity += 1;
    line.items.push({
      key: usage.key,
      itemId: usage.itemId,
      usageKind: usage.usageKind,
      clientWorkspaceId: usage.clientWorkspaceId,
      label: usage.label,
      handle: usage.handle,
      usedAt: usage.usedAt,
      actions,
    });
    for (const action of actions) {
      addFees(line.fees, action);
      addFees(fees, action);
    }
  }

  const finished = [...lines.values()].map((line) => {
    const chargeMinor = line.rate
      ? multiplyMinor(line.rate.unitPriceMinor, line.quantity)
      : null;
    const costMinor =
      line.rate && line.rate.unitCostMinor !== null
        ? multiplyMinor(line.rate.unitCostMinor, line.quantity)
        : null;
    const priced = { ...line, chargeMinor, costMinor };
    return { ...priced, ...marginOf(input.network, priced) };
  });
  finished.sort(
    (a, b) =>
      a.clientName.localeCompare(b.clientName) ||
      a.clientWorkspaceId.localeCompare(b.clientWorkspaceId) ||
      a.usageKind.localeCompare(b.usageKind) ||
      (a.rate?.effectiveFrom ?? -1) - (b.rate?.effectiveFrom ?? -1),
  );

  const byCurrency = new Map<BillingCurrency, StatementLine[]>();
  for (const line of finished) {
    if (!line.rate) continue;
    const group = byCurrency.get(line.rate.currency) ?? [];
    group.push(line);
    byCurrency.set(line.rate.currency, group);
  }
  const totals: CurrencyTotal[] = [...byCurrency.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, group]) => {
      const chargeMinor = group.reduce(
        (sum, line) => addMinor(sum, line.chargeMinor ?? 0),
        0,
      );
      const quantity = group.reduce((sum, line) => sum + line.quantity, 0);
      const costKnown = group.every((line) => line.costMinor !== null);
      const marginKnown = group.every((line) => line.marginMinor !== null);
      const costMinor = costKnown
        ? group.reduce((sum, line) => addMinor(sum, line.costMinor ?? 0), 0)
        : null;
      const marginMinor = marginKnown
        ? group.reduce((sum, line) => addMinor(sum, line.marginMinor ?? 0), 0)
        : null;
      const withheld = group.filter((line) => line.marginMinor === null).length;
      return {
        currency,
        quantity,
        chargeMinor,
        costMinor,
        marginMinor,
        marginBps:
          marginMinor === null
            ? null
            : marginBasisPoints(marginMinor, chargeMinor),
        note: withheld
          ? `A total margin is not shown: ${withheld} of ${group.length} line${group.length === 1 ? "" : "s"} ha${withheld === 1 ? "s" : "ve"} no known cost.`
          : null,
      };
    });

  return {
    period: input.period,
    network: input.network,
    clients: input.clients.map(({ workspaceId, name }) => ({
      workspaceId,
      name,
    })),
    lines: finished,
    totals,
    unratedQuantity,
    pending: input.pending
      .filter(({ clientWorkspaceId }) => names.has(clientWorkspaceId))
      .sort(
        (a, b) =>
          a.clientWorkspaceId.localeCompare(b.clientWorkspaceId) ||
          a.key.localeCompare(b.key),
      ),
    fees,
    duplicates,
  };
}

/** UTC calendar months: the current month to date and the one before it. */
export function statementPeriods(now: number): {
  current: StatementPeriod;
  previous: StatementPeriod;
} {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const start = Date.UTC(year, month, 1);
  const previousStart = Date.UTC(year, month - 1, 1);
  const name = (at: number) =>
    new Intl.DateTimeFormat("en-AU", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(at));
  return {
    current: {
      start,
      end: Date.UTC(year, month + 1, 1),
      label: `${name(start)} to date`,
    },
    previous: { start: previousStart, end: start, label: name(previousStart) },
  };
}
