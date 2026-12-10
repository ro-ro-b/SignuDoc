import { connection } from "next/server";
import type { ReactNode } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  HelpCircle,
  Info,
} from "lucide-react";

import { dualLabel } from "@/components/layout/dual-wordmark";
import { ProviderRateForm } from "@/components/workspace/provider-operations-rate-form";
import { SandboxChip } from "@/components/workspace/workspace-ui";
import { getDb } from "@/lib/db/connection";
import { tenantContextOrNull } from "@/lib/dual-tenant/context";
import { formatBaseUnits, formatRoundedAmount } from "@/lib/dual-workspace/amount";
import {
  DUAL_MAINNET_ORIGIN,
  DUAL_SANDBOX_ORIGIN,
} from "@/lib/dual-workspace/protocol";
import type { ProviderOperationsAccess } from "@/lib/managed-provider/operations/access";
import {
  statementCsv,
  statementFileName,
} from "@/lib/managed-provider/operations/export";
import {
  loadProviderOperations,
  type ProviderOperationsData,
} from "@/lib/managed-provider/operations/load";
import {
  formatBasisPoints,
  formatMinor,
} from "@/lib/managed-provider/operations/money";
import {
  DUAL_WRITE_LABELS,
  NEXT_PARTY_LABELS,
  type ClientQueueSummary,
  type OperationsItem,
} from "@/lib/managed-provider/operations/queue";
import {
  currentRates,
  USAGE_KINDS,
  USAGE_LABELS,
  type ProviderRate,
  type ProviderRateSaveAction,
} from "@/lib/managed-provider/operations/rates";
import type { ServiceSignal } from "@/lib/managed-provider/operations/service-status";
import type {
  Statement,
  StatementLine,
} from "@/lib/managed-provider/operations/statement";
import {
  consoleAccessFor,
  type ReadyProviderActor,
} from "@/lib/managed-provider/relations";

export type { ProviderRateActionState } from "@/lib/managed-provider/operations/rates";

type Ready = Extract<ProviderOperationsData, { state: "ready" }>;
type ReadyBilling = Extract<Ready["billing"], { state: "ready" }>;

/** Statements above this size are not embedded in the page as a download. */
const MAX_INLINE_CSV_BYTES = 256 * 1024;

const dateTime = new Intl.DateTimeFormat("en-AU", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
const dateOnly = new Intl.DateTimeFormat("en-AU", {
  dateStyle: "medium",
  timeZone: "UTC",
});

function When({ at, date = false }: { at: number; date?: boolean }) {
  return (
    <time dateTime={new Date(at).toISOString()}>
      {date ? dateOnly.format(at) : `${dateTime.format(at)} UTC`}
    </time>
  );
}

function feeAmount(wei: string, network: Ready["network"]) {
  return `${formatRoundedAmount(wei)} ${network === "mainnet" ? "DUAL" : "test DUAL"}`;
}

function publicActionHref(network: Ready["network"], id: string): string | null {
  if (!/^[0-9a-f]{24}$/.test(id)) return null;
  const origin =
    network === "mainnet" ? DUAL_MAINNET_ORIGIN : DUAL_SANDBOX_ORIGIN;
  return `${origin}/public/action-logs?id=${id}&limit=1`;
}

function NetworkPill({ network }: { network: Ready["network"] }) {
  return network === "sandbox" ? (
    <SandboxChip />
  ) : (
    <span className="pill pill-accent">Mainnet</span>
  );
}

function Notice({
  tone,
  children,
}: {
  tone: "warning" | "neutral";
  children: ReactNode;
}) {
  const Icon = tone === "warning" ? AlertTriangle : Info;
  return (
    <div
      className={
        tone === "warning"
          ? "flex items-start gap-3 rounded-2xl bg-(--warning-soft) px-4 py-3 text-sm leading-6 text-(--warning)"
          : "flex items-start gap-3 rounded-2xl bg-(--surface) px-4 py-3 text-sm leading-6 text-(--secondary)"
      }
      role={tone === "warning" ? "status" : undefined}
    >
      <Icon aria-hidden="true" className="mt-1 size-4 shrink-0" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

const URGENCY = {
  attention: { label: "Needs attention", className: "pill pill-danger" },
  action: {
    label: "Waiting on the client owner",
    className: "pill pill-accent",
  },
  watch: { label: "Deadline soon", className: "pill pill-warning" },
} as const;

function urgencyOf(item: OperationsItem) {
  if (item.urgency === "action" && item.next?.party !== "client_owner")
    return { label: "Readback pending", className: "pill pill-accent" };
  return URGENCY[item.urgency];
}

function QueueItem({ item }: { item: OperationsItem }) {
  const urgency = urgencyOf(item);
  const titleId = `ops-item-${item.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  return (
    <li>
      <article
        aria-labelledby={titleId}
        className="well space-y-3 px-4 py-4 sm:px-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <p className="section-eyebrow">
              {item.clientName} · {item.label}
            </p>
            <h4 className="text-[0.9375rem] font-bold text-(--fg)" id={titleId}>
              {dualLabel(item.stage)}
            </h4>
          </div>
          <span className={urgency.className}>{urgency.label}</span>
        </div>
        <dl className="grid gap-x-6 gap-y-2 text-sm leading-6 sm:grid-cols-2">
          <div>
            <dt className="text-(--tertiary)">Next responsible</dt>
            <dd className="text-(--fg)">
              {item.next ? (
                <>
                  <span className="font-semibold">
                    {NEXT_PARTY_LABELS[item.next.party]}
                  </span>
                  {": "}
                  {dualLabel(item.next.label)}
                </>
              ) : (
                "Nobody until the item is reviewed"
              )}
            </dd>
          </div>
          {item.deadline ? (
            <div>
              <dt className="text-(--tertiary)">{item.deadline.label}</dt>
              <dd className="text-(--fg)">
                <When at={item.deadline.at} date={item.deadline.dateOnly} />
              </dd>
            </div>
          ) : null}
          {item.dualWrite ? (
            <div className="sm:col-span-2">
              <dt className="text-(--tertiary)">{dualLabel("Dual write")}</dt>
              <dd className="text-(--fg)">
                <span className="font-semibold">
                  {dualLabel(DUAL_WRITE_LABELS[item.dualWrite.state])}
                </span>
                {". "}
                {dualLabel(item.dualWrite.detail)}
              </dd>
            </div>
          ) : null}
          {item.since !== null ? (
            <div>
              <dt className="text-(--tertiary)">Since</dt>
              <dd className="text-(--fg)">
                <When at={item.since} />
              </dd>
            </div>
          ) : null}
        </dl>
        {item.safeStep ? (
          <Notice tone="neutral">
            <span className="font-semibold text-(--fg)">Safe next step: </span>
            {dualLabel(item.safeStep)}
          </Notice>
        ) : null}
      </article>
    </li>
  );
}

function SummaryChips({ summary }: { summary: ClientQueueSummary }) {
  return (
    <ul aria-label="Item counts" className="flex flex-wrap gap-2">
      <li className="pill pill-danger">{summary.attention} need attention</li>
      <li className="pill pill-accent">
        {summary.action} waiting on the owner
      </li>
      <li className="pill pill-warning">{summary.watch} deadline soon</li>
      <li className="pill pill-success">{summary.onTrack} on track</li>
      {summary.notExamined ? (
        <li className="pill pill-neutral">
          at least {summary.notExamined} more not examined
        </li>
      ) : null}
    </ul>
  );
}

function WorkQueue({ data }: { data: Ready }) {
  const { queue, scope } = data;
  const clients = scope.clients.filter(
    ({ operationsGranted }) => operationsGranted,
  );
  const unavailable = new Map<string, string[]>();
  for (const entry of queue.unavailable) {
    const reasons = unavailable.get(entry.clientWorkspaceId) ?? [];
    reasons.push(entry.reason);
    unavailable.set(entry.clientWorkspaceId, reasons);
  }
  return (
    <section
      aria-labelledby="provider-ops-queue"
      className="panel space-y-5 p-5 sm:p-7"
    >
      <div className="space-y-1">
        <h3
          className="text-lg font-extrabold text-(--fg)"
          id="provider-ops-queue"
        >
          Work queue
        </h3>
        <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
          {dualLabel(
            "Agreements, issued documents, private jobs and bookings that need someone now, from each client’s own progress, issuance and quote handoff records. Titles, people, sites, amounts and files stay in the client workspace.",
          )}
        </p>
      </div>
      <ul className="grid gap-3 sm:grid-cols-2">
        {clients.map((client) => (
          <li className="well space-y-2 px-4 py-3" key={client.workspaceId}>
            <p className="text-sm font-bold text-(--fg)">{client.name}</p>
            <SummaryChips
              summary={
                queue.summaries.get(client.workspaceId) ?? {
                  attention: 0,
                  action: 0,
                  watch: 0,
                  onTrack: 0,
                  notExamined: 0,
                }
              }
            />
            {(unavailable.get(client.workspaceId) ?? []).map((reason) => (
              <p className="text-xs leading-5 text-(--warning)" key={reason}>
                {reason}
              </p>
            ))}
          </li>
        ))}
      </ul>
      {queue.items.length ? (
        <ol
          aria-label="Items needing attention, most urgent first"
          className="space-y-3"
        >
          {queue.items.map((item) => (
            <QueueItem item={item} key={item.key} />
          ))}
        </ol>
      ) : (
        <div className="well flex items-start gap-3 px-5 py-5">
          <CheckCircle2
            aria-hidden="true"
            className="mt-0.5 size-5 shrink-0 text-(--success)"
          />
          <div className="space-y-1 text-sm leading-6">
            <p className="font-bold text-(--fg)">
              Nothing needs the provider right now
            </p>
            <p className="text-(--secondary)">
              {dualLabel(
                "No held, failed or uncertain Dual writes, no owner decisions and no deadlines within three days were found in the records examined. Open items with time left are counted as on track above.",
              )}
            </p>
          </div>
        </div>
      )}
    </section>
  );
}

function RateTable({
  rates,
  names,
  now,
}: {
  rates: ProviderRate[];
  names: Map<string, string>;
  now: number;
}) {
  const current = currentRates(rates, now);
  const upcoming = rates.filter((rate) => rate.effectiveFrom > now);
  if (!current.length && !upcoming.length)
    return (
      <Notice tone="neutral">
        No rates are recorded for this provider yet. Usage below is counted with
        quantities only until a rate applies.
      </Notice>
    );
  const rows = [...current, ...upcoming];
  const appliesTo = (rate: ProviderRate) =>
    rate.clientWorkspaceId
      ? (names.get(rate.clientWorkspaceId) ?? "A client no longer in scope")
      : "Provider default";
  return (
    <>
      <ul
        aria-label="Provider rates in effect and scheduled"
        className="space-y-2 sm:hidden"
      >
        {rows.map((rate) => (
          <li className="well space-y-1 px-4 py-3 text-sm" key={rate.id}>
            <p className="font-semibold text-(--fg)">
              {appliesTo(rate)} · {USAGE_LABELS[rate.usageKind]}
            </p>
            <p className="tabular-nums text-(--fg)">
              {formatMinor(rate.unitPriceMinor, rate.currency)} per unit
            </p>
            <p className="text-(--secondary)">
              Recorded unit cost:{" "}
              {rate.unitCostMinor === null
                ? "not recorded"
                : formatMinor(rate.unitCostMinor, rate.currency)}
            </p>
            <p className="text-xs text-(--tertiary)">
              From <When at={rate.effectiveFrom} />
              {rate.effectiveFrom > now ? " (scheduled)" : ""}
            </p>
          </li>
        ))}
      </ul>
      <div
        aria-label="Provider rates"
        className="hidden overflow-x-auto rounded-2xl border border-(--border) sm:block"
        role="region"
        tabIndex={0}
      >
        <table className="w-full min-w-[36rem] text-left text-sm">
          <caption className="sr-only">
            Provider rates in effect and scheduled
          </caption>
          <thead className="bg-(--surface) text-(--tertiary)">
            <tr>
              <th className="px-3 py-2 font-semibold" scope="col">
                Applies to
              </th>
              <th className="px-3 py-2 font-semibold" scope="col">
                Usage
              </th>
              <th className="px-3 py-2 text-right font-semibold" scope="col">
                Unit price
              </th>
              <th className="px-3 py-2 text-right font-semibold" scope="col">
                Recorded unit cost
              </th>
              <th className="px-3 py-2 font-semibold" scope="col">
                From
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((rate) => (
              <tr className="border-t border-(--border)" key={rate.id}>
                <td className="px-3 py-2">{appliesTo(rate)}</td>
                <td className="px-3 py-2">{USAGE_LABELS[rate.usageKind]}</td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {formatMinor(rate.unitPriceMinor, rate.currency)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {rate.unitCostMinor === null
                    ? "Not recorded"
                    : formatMinor(rate.unitCostMinor, rate.currency)}
                </td>
                <td className="px-3 py-2">
                  <When at={rate.effectiveFrom} />
                  {rate.effectiveFrom > now ? " (scheduled)" : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function feeLine(line: StatementLine, network: Ready["network"]) {
  const parts = [`${feeAmount(line.fees.reconciledWei, network)} reconciled`];
  if (line.fees.pending) parts.push(`${line.fees.pending} pending readback`);
  if (line.fees.mismatch) parts.push(`${line.fees.mismatch} not matched`);
  return parts.join(" · ");
}

function StatementTable({ statement }: { statement: Statement }) {
  const { network } = statement;
  if (!statement.lines.length)
    return (
      <Notice tone="neutral">
        {dualLabel(
          "No completed agreement or issued document was confirmed on Dual for these clients in this period.",
        )}
      </Notice>
    );
  const lineKey = (line: StatementLine) =>
    `${line.clientWorkspaceId}:${line.usageKind}:${line.rate?.id ?? "none"}`;
  return (
    <>
      <ul
        aria-label={`Usage and charges for ${statement.period.label}`}
        className="space-y-2 sm:hidden"
      >
        {statement.lines.map((line) => (
          <li className="well space-y-1 px-4 py-3 text-sm" key={lineKey(line)}>
            <p className="font-semibold text-(--fg)">
              {line.clientName} · {USAGE_LABELS[line.usageKind]}
            </p>
            <p className="tabular-nums text-(--fg)">
              {line.quantity} ×{" "}
              {line.rate
                ? formatMinor(line.rate.unitPriceMinor, line.rate.currency)
                : "no rate set"}
              {line.rate && line.chargeMinor !== null
                ? ` = ${formatMinor(line.chargeMinor, line.rate.currency)}`
                : ""}
            </p>
            <p className="text-(--secondary)">
              Margin:{" "}
              {line.rate && line.marginMinor !== null
                ? `${formatMinor(line.marginMinor, line.rate.currency)}${line.marginBps !== null ? ` (${formatBasisPoints(line.marginBps)})` : ""}`
                : "not shown"}
            </p>
            <p className="text-xs leading-5 text-(--tertiary)">
              {dualLabel(line.marginNote)}
            </p>
            <p className="text-xs leading-5 text-(--secondary)">
              {dualLabel(`Dual fees: ${feeLine(line, network)}`)}
            </p>
          </li>
        ))}
        {statement.totals.map((total) => (
          <li
            className="rounded-2xl border border-(--border-strong) px-4 py-3 text-sm font-semibold"
            key={total.currency}
          >
            Total in {total.currency}: {total.quantity} items,{" "}
            {formatMinor(total.chargeMinor, total.currency)}
            <span className="block text-xs font-normal text-(--tertiary)">
              {total.marginMinor !== null
                ? `Margin ${formatMinor(total.marginMinor, total.currency)}${total.marginBps !== null ? ` (${formatBasisPoints(total.marginBps)})` : ""}`
                : total.note}
            </span>
          </li>
        ))}
      </ul>
      <div
        aria-label={`Statement for ${statement.period.label}`}
        className="hidden overflow-x-auto rounded-2xl border border-(--border) sm:block"
        role="region"
        tabIndex={0}
      >
        <table className="w-full min-w-[52rem] text-left text-sm">
          <caption className="sr-only">
            Usage, rates, charges and Dual fees for {statement.period.label}
          </caption>
          <thead className="bg-(--surface) text-(--tertiary)">
            <tr>
              <th className="px-3 py-2 font-semibold" scope="col">
                Client
              </th>
              <th className="px-3 py-2 font-semibold" scope="col">
                Usage
              </th>
              <th className="px-3 py-2 text-right font-semibold" scope="col">
                Quantity
              </th>
              <th className="px-3 py-2 text-right font-semibold" scope="col">
                Rate
              </th>
              <th className="px-3 py-2 text-right font-semibold" scope="col">
                Charge
              </th>
              <th className="px-3 py-2 text-right font-semibold" scope="col">
                Margin
              </th>
              <th className="px-3 py-2 font-semibold" scope="col">
                {dualLabel("Dual fees")}
              </th>
            </tr>
          </thead>
          <tbody>
            {statement.lines.map((line) => (
              <tr
                className="border-t border-(--border) align-top"
                key={lineKey(line)}
              >
                <td className="px-3 py-2">{line.clientName}</td>
                <td className="px-3 py-2">{USAGE_LABELS[line.usageKind]}</td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {line.quantity}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {line.rate
                    ? formatMinor(line.rate.unitPriceMinor, line.rate.currency)
                    : "No rate set"}
                </td>
                <td className="px-3 py-2 text-right font-semibold tabular-nums">
                  {line.rate && line.chargeMinor !== null
                    ? formatMinor(line.chargeMinor, line.rate.currency)
                    : "—"}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {line.rate && line.marginMinor !== null ? (
                    <>
                      {formatMinor(line.marginMinor, line.rate.currency)}
                      {line.marginBps !== null ? (
                        <span className="block text-xs text-(--tertiary)">
                          {formatBasisPoints(line.marginBps)}
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <span className="text-(--tertiary)">Not shown</span>
                  )}
                  <span className="block max-w-56 text-left text-xs leading-5 text-(--tertiary)">
                    {dualLabel(line.marginNote)}
                  </span>
                </td>
                <td className="px-3 py-2 text-xs leading-5">
                  {feeLine(line, network)}
                </td>
              </tr>
            ))}
          </tbody>
          {statement.totals.length ? (
            <tfoot>
              {statement.totals.map((total) => (
                <tr
                  className="border-t-2 border-(--border-strong) font-semibold"
                  key={total.currency}
                >
                  <th className="px-3 py-2" colSpan={2} scope="row">
                    Total in {total.currency}
                  </th>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {total.quantity}
                  </td>
                  <td className="px-3 py-2" />
                  <td className="px-3 py-2 text-right tabular-nums">
                    {formatMinor(total.chargeMinor, total.currency)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {total.marginMinor !== null ? (
                      `${formatMinor(total.marginMinor, total.currency)}${total.marginBps !== null ? ` (${formatBasisPoints(total.marginBps)})` : ""}`
                    ) : (
                      <span className="text-xs font-normal text-(--tertiary)">
                        {total.note}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2" />
                </tr>
              ))}
            </tfoot>
          ) : null}
        </table>
      </div>
    </>
  );
}

function FeeTrace({ statement }: { statement: Statement }) {
  const items = statement.lines.flatMap((line) =>
    line.items.map((item) => ({ ...item, clientName: line.clientName })),
  );
  if (!items.length) return null;
  return (
    <details className="group rounded-2xl border border-(--border) px-4 py-3">
      <summary className="cursor-pointer text-sm font-semibold text-(--fg)">
        {dualLabel(
          `Dual fee trace: ${items.length} item${items.length === 1 ? "" : "s"}, by exact action`,
        )}
      </summary>
      <ul className="mt-3 space-y-3">
        {items.map((item, index) => (
          <li className="well px-3 py-3 text-sm" key={index}>
            <p className="font-semibold text-(--fg)">
              {item.clientName} · {item.label}{" "}
              <span className="font-mono">{item.handle}</span>
            </p>
            <p className="text-xs text-(--tertiary)">
              Confirmed <When at={item.usedAt} />
            </p>
            {item.actions.length ? (
              <ul className="mt-2 space-y-1">
                {item.actions.map((action) => {
                  const href = publicActionHref(statement.network, action.actionId);
                  return (
                    <li
                      className="flex flex-wrap items-baseline gap-x-2 text-xs leading-5"
                      key={action.actionId}
                    >
                      <span className="text-(--secondary)">{action.step}</span>
                      {href ? (
                        <a
                          className="font-mono underline underline-offset-2"
                          href={href}
                          rel="noreferrer"
                          target="_blank"
                        >
                          {action.actionId}
                          <span className="sr-only">
                            {" "}
                            (opens public Dual action)
                          </span>
                        </a>
                      ) : (
                        <span className="font-mono">{action.actionId}</span>
                      )}
                      <span className="text-(--fg)" title={action.status === "reconciled" && action.feeWei !== null ? formatBaseUnits(action.feeWei) : undefined}>
                        {action.status === "reconciled" &&
                        action.feeWei !== null
                          ? feeAmount(action.feeWei, statement.network)
                          : action.status === "pending"
                            ? "Fee readback pending, not counted"
                            : "Readback names a different account, not counted"}
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="mt-2 text-xs text-(--tertiary)">
                {dualLabel("No exact Dual action is recorded for this item.")}
              </p>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

function StatementCard({
  statement,
  title,
}: {
  statement: Statement;
  title: string;
}) {
  const csv = statementCsv(statement);
  const csvHref =
    csv.length <= MAX_INLINE_CSV_BYTES
      ? `data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`
      : null;
  const headingId = `provider-ops-statement-${statement.period.start}`;
  const { fees } = statement;
  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="section-eyebrow">{title}</p>
          <h4 className="text-base font-bold text-(--fg)" id={headingId}>
            {statement.period.label}
          </h4>
        </div>
        {csvHref ? (
          <a
            className="btn-quiet"
            download={statementFileName(statement)}
            href={csvHref}
          >
            <Download aria-hidden="true" className="size-4" />
            Export CSV for invoicing
          </a>
        ) : (
          <p className="text-xs text-(--tertiary)">
            This statement is too large to export from the page.
          </p>
        )}
      </div>
      <StatementTable statement={statement} />
      {statement.unratedQuantity ? (
        <Notice tone="warning">
          {statement.unratedQuantity} usage item
          {statement.unratedQuantity === 1 ? " has" : "s have"} no rate in
          effect when confirmed, so{" "}
          {statement.unratedQuantity === 1 ? "it carries" : "they carry"} no
          charge.
        </Notice>
      ) : null}
      <p className="text-xs leading-5 text-(--tertiary)">
        {dualLabel(
          `Dual fees for these items: ${feeAmount(fees.reconciledWei, statement.network)} reconciled across ${fees.reconciled} action${fees.reconciled === 1 ? "" : "s"}${fees.pending ? `; ${fees.pending} awaiting exact readback and not counted` : ""}${fees.mismatch ? `; ${fees.mismatch} not matched to the client account and not counted` : ""}. ${statement.network === "sandbox" ? "Sandbox fees are test DUAL with no monetary value." : "Fees stay in DUAL; no exchange or settlement rate is applied."}`,
        )}
        {statement.duplicates.items || statement.duplicates.actions
          ? ` Repeated records counted once: ${statement.duplicates.items} item${statement.duplicates.items === 1 ? "" : "s"}, ${statement.duplicates.actions} action${statement.duplicates.actions === 1 ? "" : "s"}.`
          : ""}
      </p>
      <FeeTrace statement={statement} />
    </section>
  );
}

function Billing({
  billing,
  generatedAt,
  saveRateAction,
}: {
  billing: ReadyBilling;
  generatedAt: number;
  saveRateAction?: ProviderRateSaveAction;
}) {
  const clients = billing.current.clients;
  const names = new Map(clients.map((c) => [c.workspaceId, c.name]));
  const { feeReadback } = billing;
  return (
    <section
      aria-labelledby="provider-ops-billing"
      className="panel space-y-5 p-5 sm:p-7"
    >
      <div className="space-y-1">
        <h3
          className="text-lg font-extrabold text-(--fg)"
          id="provider-ops-billing"
        >
          Usage and billing
        </h3>
        <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
          {dualLabel(
            "Usage is limited to clients with billing access. Each agreement or issuance started at or after consent counts once after Dual confirmation and, for agreements, release. Use the statement as an invoicing preview.",
          )}
        </p>
      </div>
      <div className="space-y-2">
        <h4 className="text-base font-bold text-(--fg)">Rates</h4>
        <RateTable names={names} now={generatedAt} rates={billing.rates} />
        {saveRateAction ? (
          <ProviderRateForm
            clients={clients}
            saveRateAction={saveRateAction}
            usageOptions={USAGE_KINDS.map((kind) => ({
              kind,
              label: USAGE_LABELS[kind],
            }))}
          />
        ) : null}
      </div>
      {!feeReadback.available ? (
        <Notice tone="warning">
          {dualLabel(
            "Dual fee readback is not available on this installation, so fees not read before stay pending.",
          )}
        </Notice>
      ) : feeReadback.stillPending > 0 ? (
        <Notice tone="neutral">
          {dualLabel(
            `${feeReadback.stillPending} Dual fee${feeReadback.stillPending === 1 ? " is" : "s are"} still to be read back by exact action. ${feeReadback.readNow} ${feeReadback.readNow === 1 ? "was" : "were"} read on this visit; the rest are read on later visits, a few at a time.`,
          )}
        </Notice>
      ) : null}
      <StatementCard
        statement={billing.current}
        title="This month (UTC)"
      />
      <StatementCard
        statement={billing.previous}
        title="Last month (UTC)"
      />
    </section>
  );
}

const SIGNAL_TONE: Record<
  ServiceSignal["tone"],
  { label: string; className: string; Icon: typeof CheckCircle2 }
> = {
  ok: {
    label: "Recorded OK",
    className: "pill pill-success",
    Icon: CheckCircle2,
  },
  attention: {
    label: "Needs attention",
    className: "pill pill-danger",
    Icon: AlertTriangle,
  },
  unknown: {
    label: "Not recorded",
    className: "pill pill-neutral",
    Icon: HelpCircle,
  },
};

function ServiceStatus({ data }: { data: Ready }) {
  const clients = data.scope.clients.filter(
    ({ operationsGranted }) => operationsGranted,
  );
  return (
    <section
      aria-labelledby="provider-ops-service"
      className="panel space-y-5 p-5 sm:p-7"
    >
      <div className="space-y-1">
        <h3
          className="text-lg font-extrabold text-(--fg)"
          id="provider-ops-service"
        >
          Service status
        </h3>
        <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
          From the records each client workspace already keeps. Nothing here is
          a live health probe; what is not recorded is shown as not recorded.
        </p>
      </div>
      <ul className="grid gap-4 lg:grid-cols-2">
        {clients.map((client) => {
          const entry = data.service.find(
            (s) => s.clientWorkspaceId === client.workspaceId,
          );
          return (
            <li className="well space-y-3 px-4 py-4" key={client.workspaceId}>
              <p className="text-sm font-bold text-(--fg)">{client.name}</p>
              {entry?.signals ? (
                <ul className="space-y-3">
                  {entry.signals.map((signal) => {
                    const tone = SIGNAL_TONE[signal.tone];
                    return (
                      <li
                        className="space-y-1 text-sm leading-6"
                        key={signal.area}
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-(--fg)">
                            {signal.title}
                          </span>
                          <span className={tone.className}>
                            <tone.Icon
                              aria-hidden="true"
                              className="size-3.5"
                            />
                            {tone.label}
                          </span>
                        </div>
                        <p className="text-(--secondary)">
                          {dualLabel(signal.summary)}
                        </p>
                        {signal.asOf !== null ? (
                          <p className="text-xs text-(--tertiary)">
                            Recorded <When at={signal.asOf} />
                          </p>
                        ) : null}
                        {signal.handoff ? (
                          <p className="text-xs text-(--tertiary)">
                            Client owner opens{" "}
                            <code className="font-mono">
                              {signal.handoff.path}
                            </code>
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-sm text-(--warning)">
                  Service records could not be read for this client just now.
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Handover() {
  return (
    <section
      aria-labelledby="provider-ops-handover"
      className="panel space-y-4 p-5 sm:p-7"
    >
      <div className="space-y-1">
        <h3
          className="text-lg font-extrabold text-(--fg)"
          id="provider-ops-handover"
        >
          Client self-service handover
        </h3>
        <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
          The sealed PDF and its matching receipt are downloaded by the client
          owner, signed in to their own workspace.
        </p>
      </div>
      <ul className="space-y-2 text-sm leading-6 text-(--secondary)">
        <li>
          <span className="font-semibold text-(--fg)">Agreements:</span> open
          the agreement, then use Sealed PDF and either Holder receipt (where
          the agreement keeps one) or Certificate with Public verification.
        </li>
        <li>
          <span className="font-semibold text-(--fg)">Issued files:</span>{" "}
          open Issue a file to find each file’s verification link and its
          {dualLabel(" Dual references")}.
        </li>
      </ul>
    </section>
  );
}

/**
 * The managed service Provider Console operations view. `access` must be
 * built by the server route from a fresh authenticated identity and the
 * provider's explicit current grants; it is never accepted from a browser.
 * The route supplies `saveRateAction` only for an authenticated provider owner.
 * That action rechecks the owner and billing consent before recording a rate.
 */
export async function ProviderOperations({
  access,
  actor,
  saveRateAction,
}: {
  access: ProviderOperationsAccess;
  actor: ReadyProviderActor;
  saveRateAction?: ProviderRateSaveAction;
}) {
  await connection();
  const context = tenantContextOrNull();
  const data = await loadProviderOperations(access, {
    database: context?.database ?? getDb(),
    readCurrentAccess: (database) => consoleAccessFor(database, actor),
    transport: context?.transport ?? null,
  });
  if (data.state === "unavailable")
    return (
      <section
        aria-labelledby="provider-ops-unavailable"
        className="panel space-y-3 p-5 sm:p-7"
      >
        <h2
          className="text-xl font-extrabold text-(--fg)"
          id="provider-ops-unavailable"
        >
          Operations unavailable
        </h2>
        <Notice tone="warning">
          {data.problem} Sign in again from the Provider Console, or ask the
          provider owner to review the client grants.
        </Notice>
      </section>
    );
  const { scope } = data;
  const hasOperations = scope.clients.some(
    ({ operationsGranted }) => operationsGranted,
  );
  const hasBilling = scope.clients.some(({ billingGranted }) => billingGranted);
  return (
    <div className="space-y-6">
      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-2xl font-extrabold tracking-[-0.02em] text-(--fg)">
            Operations
          </h2>
          <NetworkPill network={data.network} />
        </div>
        <p className="flex items-center gap-2 text-sm text-(--secondary)">
          <Clock aria-hidden="true" className="size-4" />
          <span>
            {scope.clients.length} client workspace
            {scope.clients.length === 1 ? "" : "s"} in scope · read{" "}
            <When at={data.generatedAt} />
          </span>
        </p>
        {scope.unavailable.length ? (
          <Notice tone="warning">
            <ul className="space-y-1">
              {scope.unavailable.map(({ client, reason }) => (
                <li key={client.workspaceId}>
                  <span className="font-semibold">{client.name}:</span> {reason}
                </li>
              ))}
            </ul>
          </Notice>
        ) : null}
      </header>
      {scope.clients.length ? (
        <>
          {hasOperations ? <WorkQueue data={data} /> : null}
          {hasBilling && data.billing.state === "ready" ? (
            <Billing
              billing={data.billing}
              generatedAt={data.generatedAt}
              saveRateAction={saveRateAction}
            />
          ) : (
            <section
              aria-labelledby="provider-ops-billing"
              className="panel space-y-3 p-5 sm:p-7"
            >
              <h3
                className="text-lg font-extrabold text-(--fg)"
                id="provider-ops-billing"
              >
                Usage and billing
              </h3>
              {data.billing.state === "unavailable" ? (
                <Notice tone="warning">{data.billing.problem}</Notice>
              ) : (
                <Notice tone="neutral">
                  Usage and statements appear after a client grants billing
                  access.
                </Notice>
              )}
            </section>
          )}
          {hasOperations ? <ServiceStatus data={data} /> : null}
          {hasBilling ? <Handover /> : null}
        </>
      ) : (
        <section
          aria-labelledby="provider-ops-empty"
          className="panel space-y-2 p-5 sm:p-7"
        >
          <h3
            className="text-lg font-extrabold text-(--fg)"
            id="provider-ops-empty"
          >
            No client workspaces in scope
          </h3>
          <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
            Operations, usage and service status appear here for each client
            workspace that is active on this network and has granted this
            provider operations or billing access.
          </p>
        </section>
      )}
    </div>
  );
}
