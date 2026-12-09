import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { validateRateRule, type RateRule } from "@/lib/agent-reviews/analysis";
import {
  pastReviewLimit,
  type ReviewPreview,
  type StandingReviewRule,
  type StoredReview,
} from "@/lib/agent-reviews/contracts";
import {
  previewStoredReview,
  ReviewRequestError,
  type RunReviewMutation,
} from "./review-client";
import {
  Calculation,
  count,
  decimalCents,
  money,
  RateComparison,
  RateSource,
  ReviewTotal,
  signedMoney,
  time,
} from "./review-evidence";
import styles from "./freight-review.module.css";

type RateOption = Pick<RateRule, "lane" | "chargeType"> & { earliest: string };

function optionKey(option: Pick<RateRule, "lane" | "chargeType">) {
  return JSON.stringify([
    option.lane.toLowerCase(),
    option.chargeType.toLowerCase(),
  ]);
}

function rateOptions(review: StoredReview) {
  const options = new Map<string, RateOption>();
  for (const row of review.batch.shipments) {
    const key = optionKey(row);
    const existing = options.get(key);
    if (!existing || existing.earliest > row.shipmentDate) {
      options.set(key, {
        lane: row.lane,
        chargeType: row.chargeType,
        earliest: row.shipmentDate,
      });
    }
  }
  return options;
}

export function PrivateFreightReview({
  review,
  workspaceId,
  rule,
  disabled,
  run,
  onChange,
  onRule,
  onScopeChange,
}: {
  review: StoredReview;
  workspaceId: string;
  rule?: StandingReviewRule;
  disabled: boolean;
  run: RunReviewMutation;
  onChange: (review: StoredReview) => void;
  onRule: (rule: StandingReviewRule) => void;
  onScopeChange: () => void;
}) {
  const options = rateOptions(review);
  const exposure = review.outcome.highestImpactAssumption;
  const missing = review.outcome.unratedRows[0];
  const defaultOption = exposure?.rate ?? missing ?? review.batch.shipments[0];
  const [selected, setSelected] = useState(optionKey(defaultOption));
  const [amount, setAmount] = useState("");
  const [effectiveFrom, setEffectiveFrom] = useState(
    exposure?.rate.effectiveFrom ?? options.get(selected)?.earliest ?? "",
  );
  const [reference, setReference] = useState("");
  const [request, setRequest] = useState<"what-if" | "past">();
  const [preview, setPreview] = useState<{
    data: ReviewPreview;
    rate: RateRule;
  }>();
  const [past, setPast] = useState<ReviewPreview>();
  const [error, setError] = useState<string>();
  const requestRef = useRef<AbortController | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const previewTrigger = useRef<HTMLButtonElement>(null);
  const savedRateHeading = useRef<HTMLHeadingElement>(null);
  const pastHeading = useRef<HTMLHeadingElement>(null);
  const latest = review.revisions[0];
  const reviewCommand = { batchId: review.id, expectedVersion: review.version };
  const controlsDisabled = disabled || Boolean(request);

  useEffect(() => () => requestRef.current?.abort(), []);
  useEffect(() => {
    if (preview) previewHeading.current?.focus();
  }, [preview]);
  useEffect(() => {
    if (past) pastHeading.current?.focus();
  }, [past]);

  function clearPreview() {
    setPreview(undefined);
    setError(undefined);
  }

  async function readPreview(rate: RateRule, type: "what-if" | "past") {
    if (requestRef.current || disabled) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setRequest(type);
    setError(undefined);
    try {
      const data = await previewStoredReview(
        workspaceId,
        { ...reviewCommand, rate },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (type === "what-if") setPreview({ data, rate });
      else setPast(data);
    } catch (reason) {
      if (!controller.signal.aborted) {
        if (reason instanceof ReviewRequestError && reason.invalidScope) {
          onScopeChange();
          return;
        }
        setError(
          reason instanceof Error
            ? reason.message
            : "The rate could not be previewed.",
        );
      }
    } finally {
      if (!controller.signal.aborted) {
        requestRef.current = null;
        setRequest(undefined);
      }
    }
  }

  function testRate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (controlsDisabled) return;
    try {
      const selection = options.get(selected);
      if (!selection || !reference.trim())
        throw new Error("Choose a charge and enter its source reference.");
      const rate = validateRateRule({
        lane: selection.lane,
        chargeType: selection.chargeType,
        amountCents: decimalCents(amount),
        effectiveFrom,
        reference: reference.trim(),
      });
      setPreview(undefined);
      void readPreview(rate, "what-if");
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Check the revised rate.",
      );
    }
  }

  const originalRate =
    preview &&
    review.batch.rates.find(
      (candidate) =>
        optionKey(candidate) === selected &&
        candidate.effectiveFrom === preview.rate.effectiveFrom,
    );
  const changed = past?.previousBatches.filter(
    (batch) => batch.affectedRows > 0,
  ).length;

  return (
    <>
      <div className={styles.heroGrid}>
        <div>
          <p className={styles.note}>
            {review.carrier} · Imported{" "}
            <time dateTime={review.createdAt}>
              {time(review.createdAt)} UTC
            </time>
          </p>
          <ReviewTotal outcome={review.outcome} />
          {review.outcome.unratedRows.length > 0 && (
            <p className={styles.warning}>
              {count(review.outcome.unratedRows.length, "charge")} still need a
              matching rate.
            </p>
          )}
        </div>
        <div className={styles.step}>
          <h3>Largest rate exposure</h3>
          {exposure ? (
            <>
              <p>
                <strong>{money(exposure.disputeCents)}</strong> across{" "}
                {count(exposure.shipmentCount, "shipment")} rely on the{" "}
                {money(exposure.rate.amountCents)} rate for{" "}
                {exposure.rate.chargeType} on {exposure.rate.lane}.
              </p>
              <RateSource rate={exposure.rate} />
            </>
          ) : (
            <p>
              No matched charges currently contribute to the recommended
              dispute.
            </p>
          )}
        </div>
      </div>
      <details className={styles.details}>
        <summary>What would change this?</summary>
        <p>
          {exposure?.evidenceNeeded ??
            "Use an approved rate card or amendment to test a dated rate."}
        </p>
        <form className={styles.form} onSubmit={testRate}>
          <fieldset className={styles.fields} disabled={controlsDisabled}>
            <label className={styles.field}>
              <span>Lane and charge</span>
              <select
                className="field-input"
                value={selected}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  setSelected(next);
                  setAmount("");
                  setReference("");
                  setEffectiveFrom(
                    exposure && next === optionKey(exposure.rate)
                      ? exposure.rate.effectiveFrom
                      : (options.get(next)?.earliest ?? ""),
                  );
                  clearPreview();
                }}
              >
                {[...options].map(([key, option]) => (
                  <option key={key} value={key}>
                    {option.lane} · {option.chargeType}
                  </option>
                ))}
              </select>
            </label>
            <label className={styles.field}>
              <span>Revised rate (AUD)</span>
              <input
                className="field-input"
                inputMode="decimal"
                placeholder="92.00"
                value={amount}
                required
                onChange={(event) => {
                  setAmount(event.currentTarget.value);
                  clearPreview();
                }}
              />
            </label>
            <label className={styles.field}>
              <span>Effective from</span>
              <input
                className="field-input"
                type="date"
                min="0001-01-01"
                max="9999-12-31"
                value={effectiveFrom}
                required
                onChange={(event) => {
                  setEffectiveFrom(event.currentTarget.value);
                  clearPreview();
                }}
              />
            </label>
            <label className={styles.field}>
              <span>Rate card or amendment reference</span>
              <input
                className="field-input"
                maxLength={500}
                value={reference}
                required
                onChange={(event) => {
                  setReference(event.currentTarget.value);
                  clearPreview();
                }}
              />
            </label>
          </fieldset>
          <div className={styles.actions}>
            <Button
              ref={previewTrigger}
              type="submit"
              variant="outline"
              disabled={controlsDisabled}
            >
              {request === "what-if" ? "Calculating…" : "Preview rate change"}
            </Button>
          </div>
        </form>
        {preview && (
          <div className={styles.cardSection}>
            <h3 ref={previewHeading} tabIndex={-1}>
              Proposed rate change
            </h3>
            <RateComparison
              preview={preview.data.preview}
              rate={preview.rate}
              originalRate={originalRate}
            />
            {preview.data.preview.affectedRows.length > 0 ? (
              <div className={styles.actions}>
                <Button
                  type="button"
                  disabled={controlsDisabled}
                  onClick={() =>
                    void run(
                      {
                        action: "save",
                        ...reviewCommand,
                        rate: preview.rate,
                        previewToken: preview.data.previewToken,
                        saveForFuture: false,
                      },
                      ({ review }) => onChange(review),
                      "Rate change saved for this batch only.",
                    )
                  }
                >
                  Save for this batch only
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={controlsDisabled}
                  onClick={() => {
                    clearPreview();
                    previewTrigger.current?.focus();
                  }}
                >
                  Discard preview
                </Button>
              </div>
            ) : (
              <p>
                This rate would leave the charges in this batch as they are.
              </p>
            )}
          </div>
        )}
      </details>
      {latest?.rate && (
        <section
          className={styles.cardSection}
          aria-labelledby="saved-rate-heading"
        >
          <h3 id="saved-rate-heading" ref={savedRateHeading} tabIndex={-1}>
            Rate change saved to this batch
          </h3>
          <p>
            {latest.rate.lane} · {latest.rate.chargeType} ·{" "}
            {money(latest.rate.amountCents)}
          </p>
          <RateSource rate={latest.rate} />
          {review.revisions[1] && (
            <p className={styles.note}>
              Previous result {money(review.revisions[1].disputeCents)} across{" "}
              {count(review.revisions[1].disputedShipmentCount, "shipment")}.
            </p>
          )}
          {!rule && (
            <p>
              Try this change on earlier reviews for {review.carrier} before
              choosing whether to use it on future imports.
            </p>
          )}
          {rule && (
            <p>
              {rule.disabledAt
                ? "The future carrier check is off."
                : "This rate is active for future imports for this carrier."}
            </p>
          )}
          <div className={styles.actions}>
            {!rule && !past && (
              <Button
                type="button"
                disabled={controlsDisabled}
                onClick={() => {
                  if (latest.rate) void readPreview(latest.rate, "past");
                }}
              >
                {request === "past"
                  ? "Checking saved reviews…"
                  : "Try on past reviews"}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              disabled={controlsDisabled}
              onClick={() =>
                void run(
                  { action: "undo", ...reviewCommand },
                  ({ review }) => onChange(review),
                  "The batch now uses the previous saved rates.",
                )
              }
            >
              Undo rate change in this batch
            </Button>
          </div>
          {past && !rule && (
            <div className={styles.cardSection}>
              <h3 ref={pastHeading} tabIndex={-1}>
                Past review comparison
              </h3>
              {past.previousBatches.length ? (
                <>
                  <p>
                    This check would affect {changed} of{" "}
                    {past.previousBatches.length} earlier reviews for{" "}
                    {review.carrier}. Those reviews retain their saved results.
                  </p>
                  <ul className={styles.evidenceList}>
                    {past.previousBatches.map((batch) => (
                      <li key={batch.id}>
                        <strong>{batch.label}</strong>
                        <span>
                          {money(batch.currentDisputeCents)} →{" "}
                          {money(batch.previewDisputeCents)} ·{" "}
                          {batch.affectedRows
                            ? `${count(batch.affectedRows, "charge")} affected (${signedMoney(batch.disputeDeltaCents)})`
                            : "Same charges"}
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <p>
                  There are no earlier imported reviews for this carrier to
                  compare.
                </p>
              )}
              {past.previousBatchesTruncated && (
                <p>
                  Showing the {pastReviewLimit} most recent earlier reviews for
                  this carrier.
                </p>
              )}
              <p>
                Using this rate in future reviews applies it to matching charges
                on or after{" "}
                <time dateTime={latest.rate.effectiveFrom}>
                  {latest.rate.effectiveFrom}
                </time>
                , until a newer applicable rate takes effect.
              </p>
              <div className={styles.actions}>
                <Button
                  type="button"
                  disabled={controlsDisabled}
                  onClick={() =>
                    void run(
                      {
                        action: "adopt",
                        ...reviewCommand,
                        previewToken: past.previewToken,
                      },
                      ({ rule }) => {
                        onRule(rule);
                        setPast(undefined);
                        savedRateHeading.current?.focus();
                      },
                      "Future check enabled for this carrier.",
                    )
                  }
                >
                  Use this rate for future {review.carrier} reviews
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={controlsDisabled}
                  onClick={() => {
                    setPast(undefined);
                    savedRateHeading.current?.focus();
                  }}
                >
                  Back to this review
                </Button>
              </div>
            </div>
          )}
        </section>
      )}
      {error && (
        <p className={styles.warning} role="alert">
          {error}
        </p>
      )}
      <Calculation outcome={review.outcome} />
    </>
  );
}
