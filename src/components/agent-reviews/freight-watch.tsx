import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  reviewWatchCadence,
  type ReviewWatch,
  type ReviewWatchResult,
} from "@/lib/agent-reviews/contracts";
import type { RunReviewMutation, WatchCommand } from "./review-client";
import {
  count,
  decimalCents,
  money,
  signedMoney,
  time,
} from "./review-evidence";
import styles from "./freight-review.module.css";

function watchCarrierKey(carrier: string) {
  return carrier.trim().toLowerCase();
}

function watchSettings(watch: ReviewWatch): WatchCommand {
  return {
    action: "watch",
    carrier: watch.carrier,
    expectedVersion: watch.version,
    status: watch.status,
    thresholdCents: watch.thresholdCents,
    budgetCents: watch.budgetCents,
  };
}

function WatchResult({ result }: { result: ReviewWatchResult }) {
  return (
    <div className={styles.cardSection}>
      <h3>Latest result</h3>
      <p>
        Checked{" "}
        <time dateTime={result.checkedAt}>{time(result.checkedAt)} UTC</time> ·{" "}
        {count(result.batchCount, "new review")} · {money(result.spendCents)}{" "}
        spent
      </p>
      {result.status === "missing_source" && (
        <p className={styles.warning}>
          <strong>Missing source.</strong>{" "}
          {result.batchCount === 0
            ? "No new imported review was available for this check."
            : "A review is missing a matching rate or an earlier review to compare against."}
        </p>
      )}
      {result.status === "flagged" && (
        <p className={styles.warning}>
          <strong>Threshold exceeded.</strong>{" "}
          {count(result.flaggedBatches.length, "review")} changed by more than{" "}
          {money(result.thresholdCents)}.
        </p>
      )}
      {result.status === "clear" && (
        <p>
          No dispute total changed by more than {money(result.thresholdCents)}.
        </p>
      )}
      {result.comparisons.length > 0 && (
        <details className={styles.details}>
          <summary>Show checked reviews</summary>
          <ul className={styles.evidenceList}>
            {result.comparisons.map(
              ({ batch, priorDisputeCents, deltaCents }) => (
                <li key={batch.id}>
                  <strong>{batch.label}</strong>
                  <span>
                    {deltaCents === null || priorDisputeCents === null
                      ? batch.unratedCount > 0
                        ? `${count(batch.unratedCount, "unrated charge")}`
                        : "Comparison evidence missing"
                      : `${money(priorDisputeCents)} → ${money(batch.disputeCents)} (${signedMoney(deltaCents)})`}
                  </span>
                </li>
              ),
            )}
          </ul>
        </details>
      )}
    </div>
  );
}

function WatchForm({
  watch,
  carriers,
  disabled,
  run,
  onWatch,
}: {
  watch?: ReviewWatch;
  carriers?: string[];
  disabled: boolean;
  run: RunReviewMutation;
  onWatch: (watch: ReviewWatch) => void;
}) {
  const [error, setError] = useState<string>();

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    setError(undefined);
    const form = new FormData(event.currentTarget);
    try {
      const carrier =
        watch?.carrier ?? String(form.get("carrier") ?? "").trim();
      if (!carrier) throw new Error("Choose a carrier for the watch.");
      const thresholdCents = decimalCents(String(form.get("threshold") ?? ""));
      const budgetCents = decimalCents(String(form.get("budget") ?? ""));
      void run(
        {
          action: "watch",
          carrier,
          expectedVersion: watch?.version ?? 0,
          status: watch?.status ?? "active",
          thresholdCents,
          budgetCents,
        },
        ({ watch }) => onWatch(watch),
        watch ? "Weekly watch settings updated." : "Weekly watch scheduled.",
      );
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Check the watch settings.",
      );
    }
  }

  return (
    <form className={styles.form} onSubmit={save}>
      <fieldset className={styles.fields} disabled={disabled}>
        {!watch && (
          <label className={styles.field}>
            <span>Carrier</span>
            <select
              className="field-input"
              name="carrier"
              required
              defaultValue={carriers?.length === 1 ? carriers[0] : ""}
            >
              <option value="" disabled>
                Choose a carrier
              </option>
              {carriers?.map((carrier) => (
                <option key={carrier} value={carrier}>
                  {carrier}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className={styles.field}>
          <span>Alert above change of (AUD)</span>
          <input
            className="field-input"
            name="threshold"
            inputMode="decimal"
            defaultValue={watch ? (watch.thresholdCents / 100).toFixed(2) : ""}
            placeholder="100.00"
            required
          />
        </label>
        <label className={styles.field}>
          <span>Budget per check (AUD)</span>
          <input
            className="field-input"
            name="budget"
            inputMode="decimal"
            defaultValue={watch ? (watch.budgetCents / 100).toFixed(2) : "0.00"}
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
        <Button
          type="submit"
          variant={watch ? "outline" : "default"}
          disabled={disabled}
        >
          {watch ? "Save watch settings" : "Start weekly watch"}
        </Button>
      </div>
    </form>
  );
}

export function FreightWatch({
  watches,
  carriers,
  disabled,
  run,
  onWatch,
}: {
  watches: ReviewWatch[];
  carriers: string[];
  disabled: boolean;
  run: RunReviewMutation;
  onWatch: (watch: ReviewWatch) => void;
}) {
  const watched = new Set(
    watches.map((watch) => watchCarrierKey(watch.carrier)),
  );
  const available = [
    ...new Map(
      carriers.map((carrier) => [watchCarrierKey(carrier), carrier]),
    ).values(),
  ].filter((carrier) => !watched.has(watchCarrierKey(carrier)));
  return (
    <section className={styles.card} aria-labelledby="freight-watch-heading">
      <h2 id="freight-watch-heading">Weekly review watch</h2>
      <p className={styles.intro}>
        Every {reviewWatchCadence.weekday} at {reviewWatchCadence.time}{" "}
        {reviewWatchCadence.timeZone}, check new imports against the previous
        review for that carrier. Alerts show here when the dispute total moves
        beyond your threshold or source evidence is missing. Each check costs
        A$0.
      </p>
      {watches.map((watch) => {
        const active = watch.status === "active";
        return (
          <section
            className={styles.cardSection}
            key={watch.id}
            aria-label={`Weekly watch for ${watch.carrier}`}
          >
            <h3>{watch.carrier}</h3>
            <p>
              {active ? "Active" : watch.status === "paused" ? "Paused" : "Off"}{" "}
              · {money(watch.thresholdCents)} change threshold ·{" "}
              {money(watch.budgetCents)} budget per check
            </p>
            {watch.nextRunAt && active && (
              <p>
                Next check{" "}
                <time dateTime={watch.nextRunAt}>
                  {time(watch.nextRunAt)} UTC
                </time>
                .
              </p>
            )}
            <div className={styles.actions}>
              <Button
                type="button"
                variant="outline"
                disabled={disabled}
                onClick={() =>
                  void run(
                    {
                      ...watchSettings(watch),
                      status: active ? "paused" : "active",
                    },
                    ({ watch }) => onWatch(watch),
                    active ? "Weekly watch paused." : "Weekly watch resumed.",
                  )
                }
              >
                {active ? "Pause watch" : "Resume watch"}
              </Button>
            </div>
            {watch.latestResult ? (
              <WatchResult result={watch.latestResult} />
            ) : (
              <p className={styles.note}>The first check is pending.</p>
            )}
            <details className={styles.details}>
              <summary>Edit watch settings</summary>
              <WatchForm
                key={`${watch.id}:${watch.version}`}
                watch={watch}
                disabled={disabled}
                run={run}
                onWatch={onWatch}
              />
            </details>
          </section>
        );
      })}
      {available.length > 0 ? (
        <details className={styles.details}>
          <summary>Set up a weekly watch</summary>
          <WatchForm
            carriers={available}
            disabled={disabled}
            run={run}
            onWatch={onWatch}
          />
        </details>
      ) : (
        watches.length === 0 && (
          <p>Import a batch to start a watch for its carrier.</p>
        )
      )}
    </section>
  );
}
