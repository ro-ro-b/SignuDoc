import { CSV_BYTE_ORDER_MARK, csvLine } from "../../csv.ts";
import { USAGE_LABELS } from "./rates.ts";
import type { Statement } from "./statement.ts";

export const STATEMENT_CSV_HEADER = [
  "period_start_utc",
  "period_end_utc",
  "network",
  "client_workspace_id",
  "client_name",
  "usage",
  "item",
  "confirmed_at_utc",
  "billable",
  "quantity",
  "currency",
  "unit_price_minor",
  "charge_minor",
  "dual_action_ids",
  "dual_fee_wei_reconciled",
  "dual_fee_unit",
  "dual_fee_status",
  "note",
] as const;

const iso = (at: number) => new Date(at).toISOString();

/**
 * One row per usage item, ready to be an invoice input: every billable row
 * names its rate, its charge in integer minor units and the exact Dual
 * actions behind it. Unrated and pending usage is included with billable=no
 * and an empty charge, so nothing is dropped and nothing is guessed. Margins
 * and recorded costs stay out of the export.
 */
export function statementCsv(statement: Statement): string {
  const { period, network } = statement;
  const feeUnit =
    network === "mainnet" ? "DUAL base units" : "test DUAL base units";
  let csv = CSV_BYTE_ORDER_MARK + csvLine(STATEMENT_CSV_HEADER);
  for (const line of statement.lines) {
    for (const item of line.items) {
      const reconciled = item.actions.reduce(
        (sum, action) =>
          action.feeWei === null ? sum : sum + BigInt(action.feeWei),
        BigInt(0),
      );
      const statuses = new Set(item.actions.map(({ status }) => status));
      const feeStatus = !item.actions.length
        ? "no_dual_action"
        : statuses.size === 1
          ? [...statuses][0]
          : "partial";
      csv += csvLine([
        iso(period.start),
        iso(period.end),
        network,
        line.clientWorkspaceId,
        line.clientName,
        USAGE_LABELS[line.usageKind],
        item.handle,
        iso(item.usedAt),
        line.rate ? "yes" : "no",
        1,
        line.rate?.currency ?? "",
        line.rate?.unitPriceMinor ?? "",
        line.rate?.unitPriceMinor ?? "",
        item.actions.map(({ actionId }) => actionId).join(" "),
        reconciled.toString(),
        feeUnit,
        feeStatus,
        line.rate ? "" : "No rate set for this usage",
      ]);
    }
  }
  for (const pending of statement.pending) {
    csv += csvLine([
      iso(period.start),
      iso(period.end),
      network,
      pending.clientWorkspaceId,
      statement.clients.find(
        ({ workspaceId }) => workspaceId === pending.clientWorkspaceId,
      )?.name ?? "",
      USAGE_LABELS[pending.usageKind],
      pending.handle,
      "",
      "no",
      0,
      "",
      "",
      "",
      "",
      "",
      feeUnit,
      "pending",
      `Pending: ${pending.reason}`,
    ]);
  }
  return csv;
}

export function statementFileName(statement: Statement): string {
  const month = new Date(statement.period.start).toISOString().slice(0, 7);
  return `provider-statement-${statement.network}-${month}.csv`;
}
