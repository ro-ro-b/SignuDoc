import { FileCheck2 } from "lucide-react";
import {
  formatReviewCurrency,
  type RatePreview,
  type RateRule,
  type ReviewAnalysis,
} from "@/lib/agent-reviews/analysis";
import styles from "./freight-review.module.css";

export function money(cents: number) {
  return formatReviewCurrency(cents).replace(/\.00$/, "");
}

export function count(amount: number, unit: string) {
  return `${amount.toLocaleString("en-AU")} ${unit}${amount === 1 ? "" : "s"}`;
}

export function signedMoney(cents: number) {
  return `${cents > 0 ? "+" : ""}${money(cents)}`;
}

export function time(value: string) {
  return new Intl.DateTimeFormat("en-AU", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(value));
}

export function decimalCents(value: string) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new Error("Enter an AUD amount such as 92.00.");
  const cents =
    Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents))
    throw new Error("Enter a smaller AUD amount.");
  return cents;
}

export function ReviewTotal({ outcome }: { outcome: ReviewAnalysis }) {
  return (
    <div className={styles.total} aria-live="polite" aria-atomic="true">
      <span>Recommended dispute</span>
      <strong>{money(outcome.disputeCents)}</strong>
      <p>
        {count(outcome.disputedRows.length, "charge")} across{" "}
        {count(outcome.shipmentCount, "shipment")} reviewed
      </p>
    </div>
  );
}

export function RateSource({ rate }: { rate: RateRule }) {
  return (
    <div className={styles.source}>
      <FileCheck2 size={17} aria-hidden="true" />
      <p>
        <strong>{rate.reference ?? "No source reference supplied"}</strong>
        <span>
          Effective{" "}
          <time dateTime={rate.effectiveFrom}>{rate.effectiveFrom}</time>
        </span>
      </p>
    </div>
  );
}

function optionalMoney(value: number | null) {
  return value === null ? "No rate" : money(value);
}

function PreviewMetric({
  outcome,
  label,
}: {
  outcome: ReviewAnalysis;
  label: string;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <strong>{money(outcome.disputeCents)}</strong>
      </dd>
      <dd>{count(outcome.disputedRows.length, "disputed charge")}</dd>
    </div>
  );
}

export function RateComparison({
  preview,
  rate,
  originalRate,
}: {
  preview: RatePreview;
  rate: RateRule;
  originalRate?: RateRule;
}) {
  return (
    <div className={styles.comparison}>
      <dl className={styles.compareTotals}>
        <PreviewMetric label="Before" outcome={preview.current} />
        <PreviewMetric label="After" outcome={preview.preview} />
      </dl>
      <p>
        <strong>{signedMoney(preview.disputeDeltaCents)}</strong> in the
        recommended dispute. {count(preview.affectedRows.length, "charge")}{" "}
        affected.
      </p>
      <p>
        {rate.lane} · {rate.chargeType} · revised rate {money(rate.amountCents)}
      </p>
      {originalRate && (
        <p>
          Previous rate {money(originalRate.amountCents)} ·{" "}
          {originalRate.reference ?? "Source reference missing"} · effective{" "}
          <time dateTime={originalRate.effectiveFrom}>
            {originalRate.effectiveFrom}
          </time>
        </p>
      )}
      <RateSource rate={rate} />
      {preview.affectedRows.length > 0 && (
        <details className={styles.details}>
          <summary>Affected charges</summary>
          <ul className={styles.evidenceList}>
            {preview.affectedRows.map((row) => (
              <li key={`${row.id}:${row.chargeType}`}>
                <div>
                  <strong>{row.id}</strong> ·{" "}
                  <time dateTime={row.shipmentDate}>{row.shipmentDate}</time>
                  <span className={styles.rowMeta}>
                    Billed {money(row.billedCents)}
                  </span>
                </div>
                <div>
                  <span>
                    Rate {optionalMoney(row.currentExpectedCents)} →{" "}
                    {optionalMoney(row.previewExpectedCents)}
                  </span>
                  <span className={styles.rowMeta}>
                    Dispute {optionalMoney(row.currentDisputeCents)} →{" "}
                    {optionalMoney(row.previewDisputeCents)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
      {preview.preview.unratedRows.length > 0 && (
        <p className={styles.warning}>
          {count(preview.preview.unratedRows.length, "charge")} would still need
          a matching rate.
        </p>
      )}
    </div>
  );
}

export function Calculation({ outcome }: { outcome: ReviewAnalysis }) {
  return (
    <details className={styles.details}>
      <summary>Show the calculation</summary>
      <p>
        Each disputed amount is the billed amount minus the applicable rate. The
        applicable rate is the latest one in force on the shipment date.
      </p>
      {outcome.disputedRows.length > 0 ? (
        <ul className={styles.evidenceList}>
          {outcome.disputedRows.map((row) => (
            <li key={`${row.id}:${row.chargeType}`}>
              <div>
                <strong>{row.id}</strong> · {row.chargeType}
                <span className={styles.rowMeta}>
                  {row.lane} ·{" "}
                  <time dateTime={row.shipmentDate}>{row.shipmentDate}</time>
                </span>
              </div>
              <div>
                <span>
                  Billed {money(row.billedCents)} · rate{" "}
                  {money(row.expectedCents)}
                </span>
                <strong className={styles.rowMeta}>
                  Dispute {money(row.disputeCents)}
                </strong>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p>No matched charges exceed their rate.</p>
      )}
      {outcome.unratedRows.length > 0 && (
        <>
          <p className={styles.warning}>
            {count(outcome.unratedRows.length, "charge")} without a matching
            rate. These need source evidence before you can assess them.
          </p>
          <ul className={styles.evidenceList}>
            {outcome.unratedRows.map((row) => (
              <li key={`${row.id}:${row.chargeType}`}>
                <strong>{row.id}</strong>
                <span>
                  {row.lane} · {row.chargeType} ·{" "}
                  <time dateTime={row.shipmentDate}>{row.shipmentDate}</time>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}
