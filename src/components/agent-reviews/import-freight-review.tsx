import { useState, type FormEvent } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { northlineExampleCsv } from "@/lib/agent-reviews/example";
import type { StoredReview } from "@/lib/agent-reviews/contracts";
import type { RunReviewMutation } from "./review-client";
import styles from "./freight-review.module.css";

const maxCsvLength = 400_000;
const downloadUrl = (value: string) =>
  `data:text/csv;charset=utf-8,${encodeURIComponent(value)}`;

async function readCsv(file: FormDataEntryValue | null, label: string) {
  if (!(file instanceof File) || !file.size)
    throw new Error(`Choose a ${label} CSV.`);
  const contents = await file.text();
  if (contents.length > maxCsvLength)
    throw new Error(
      `The ${label} CSV is too large. Split it into smaller files.`,
    );
  return contents;
}

export function ImportFreightReview({
  disabled,
  run,
  onImport,
}: {
  disabled: boolean;
  run: RunReviewMutation;
  onImport: (review: StoredReview) => void;
}) {
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string>();

  async function importBatch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || reading) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    setReading(true);
    setError(undefined);
    try {
      const [shipmentsCsv, ratesCsv] = await Promise.all([
        readCsv(data.get("shipments"), "shipment"),
        readCsv(data.get("rates"), "rate"),
      ]);
      await run(
        {
          action: "import",
          label: String(data.get("label") ?? "").trim(),
          carrier: String(data.get("carrier") ?? "").trim(),
          shipmentsCsv,
          ratesCsv,
        },
        ({ review }) => {
          form.reset();
          onImport(review);
        },
        "Batch imported into your private review history.",
      );
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : "The CSV files could not be read.",
      );
    } finally {
      setReading(false);
    }
  }

  return (
    <section
      className={styles.card}
      id="freight-import"
      aria-labelledby="freight-import-heading"
    >
      <h2 id="freight-import-heading">Import your own batch</h2>
      <p className={styles.intro}>
        Compare billed charges with the rate in force on each shipment date. The
        imported batch and its review stay in this workspace.
      </p>
      <form className={styles.form} onSubmit={importBatch}>
        <fieldset className={styles.fields} disabled={disabled || reading}>
          <label className={styles.field}>
            <span>Review name</span>
            <input
              className="field-input"
              name="label"
              maxLength={160}
              placeholder="November freight review"
              required
            />
          </label>
          <label className={styles.field}>
            <span>Carrier</span>
            <input
              className="field-input"
              name="carrier"
              maxLength={160}
              required
            />
          </label>
          <label className={styles.field}>
            <span>Shipments CSV</span>
            <input
              className="field-input"
              name="shipments"
              type="file"
              accept=".csv,text/csv"
              required
            />
          </label>
          <label className={styles.field}>
            <span>Rates CSV</span>
            <input
              className="field-input"
              name="rates"
              type="file"
              accept=".csv,text/csv"
              required
            />
          </label>
        </fieldset>
        {error && (
          <p className={styles.warning} role="alert">
            {error}
          </p>
        )}
        <div className={styles.actions}>
          <Button type="submit" disabled={disabled || reading}>
            {reading ? "Reading files…" : "Import and review"}
          </Button>
        </div>
      </form>
      <details className={styles.details}>
        <summary>CSV columns and samples</summary>
        <p>
          Use dates in YYYY-MM-DD and amounts in AUD. To import the fictional
          samples into your history, give the carrier a name such as Northline
          Sample.
        </p>
        <p>
          <strong>Shipments</strong> · Shipment ID, Lane, Shipment date, Charge
          type, Billed amount
        </p>
        <p>
          <strong>Rates</strong> · Lane, Charge type, Rate, Effective from,
          Reference
        </p>
        <div className={styles.actions}>
          <a
            className={styles.sample}
            href={downloadUrl(northlineExampleCsv.shipmentsCsv)}
            download="fictional-northline-shipments.csv"
          >
            <Download size={16} aria-hidden="true" /> Fictional shipments CSV
          </a>
          <a
            className={styles.sample}
            href={downloadUrl(northlineExampleCsv.ratesCsv)}
            download="fictional-northline-rates.csv"
          >
            <Download size={16} aria-hidden="true" /> Fictional rates CSV
          </a>
        </div>
      </details>
    </section>
  );
}
