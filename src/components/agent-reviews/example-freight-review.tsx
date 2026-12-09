import { useRef, useState } from "react";
import { ArrowRight, FlaskConical } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  analyzeReviewBatch,
  applyRateRevision,
  previewRateRevision,
  type ReviewBatch,
} from "@/lib/agent-reviews/analysis";
import {
  northlineExample,
  northlineExampleRevision,
} from "@/lib/agent-reviews/example";
import {
  Calculation,
  count,
  money,
  RateComparison,
  RateSource,
  ReviewTotal,
} from "./review-evidence";
import styles from "./freight-review.module.css";

const original = analyzeReviewBatch(northlineExample);
const revised = previewRateRevision(northlineExample, northlineExampleRevision);
const originalRate = northlineExample.rates.find(
  (rate) =>
    rate.lane === northlineExampleRevision.lane &&
    rate.chargeType === northlineExampleRevision.chargeType,
);

const historicalExamples = [
  { label: "Early November example", date: "2026-11-01", billedCents: 7_500 },
  { label: "October example", date: "2026-10-16", billedCents: 9_200 },
  { label: "September example", date: "2026-09-17", billedCents: 9_200 },
].map(({ billedCents, date, label }) => {
  const batch: ReviewBatch = {
    ...northlineExample,
    label,
    rates: [
      ...northlineExample.rates,
      {
        ...northlineExampleRevision,
        amountCents: 0,
        effectiveFrom: "2026-09-01",
      },
    ],
    shipments: [
      { ...northlineExample.shipments[0], shipmentDate: date, billedCents },
    ],
  };
  const before = analyzeReviewBatch(batch);
  const after = analyzeReviewBatch(
    applyRateRevision(batch, northlineExampleRevision),
  );
  return { label, before: before.disputeCents, after: after.disputeCents };
});

type Step = "original" | "preview" | "applied" | "past" | "future";

export function ExampleFreightReview() {
  const [step, setStep] = useState<Step>("original");
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const applied = step === "applied" || step === "past" || step === "future";
  const exposure = (applied ? revised.preview : original)
    .highestImpactAssumption;
  const changed = historicalExamples.filter(
    (batch) => batch.before !== batch.after,
  ).length;

  function show(next: Step) {
    setStep(next);
    requestAnimationFrame(() => stepHeading.current?.focus());
  }

  return (
    <section
      className={`${styles.card} ${styles.example}`}
      aria-labelledby="freight-example"
    >
      <div className={styles.tag}>
        <FlaskConical size={16} aria-hidden="true" /> Fictional example
      </div>
      <div className={styles.heroGrid}>
        <div>
          <h2 id="freight-example">Northline freight charges</h2>
          <p className={styles.intro}>
            Try a review of 200 fictional shipments. Example changes only last
            while this page is open.
          </p>
          <ReviewTotal outcome={applied ? revised.preview : original} />
          {applied && (
            <p className={styles.note}>
              Originally {money(original.disputeCents)} across{" "}
              {count(original.disputedRows.length, "charge")}.
            </p>
          )}
        </div>
        <div className={styles.step}>
          <h3 tabIndex={-1} ref={stepHeading} aria-live="polite">
            {step === "original" && "A revised rate is available"}
            {step === "preview" && "Two surcharges are valid"}
            {step === "applied" && "Check the rate dates next time?"}
            {step === "past" &&
              `This would change ${changed} of ${historicalExamples.length} example reviews`}
            {step === "future" && "Future Northline check on in this example"}
          </h3>
          {step === "original" && (
            <>
              <p>
                See which {northlineExampleRevision.chargeType.toLowerCase()}{" "}
                charges would change before applying the new rate.
              </p>
              <div className={styles.actions}>
                <Button type="button" onClick={() => show("preview")}>
                  Preview revised rate <ArrowRight aria-hidden="true" />
                </Button>
              </div>
            </>
          )}
          {step === "preview" && (
            <>
              <p>
                The {money(northlineExampleRevision.amountCents)} rate was in
                force on both shipment dates.
              </p>
              <RateComparison
                preview={revised}
                rate={northlineExampleRevision}
                originalRate={originalRate}
              />
              <div className={styles.actions}>
                <Button type="button" onClick={() => show("applied")}>
                  Apply to this example
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => show("original")}
                >
                  Keep current rate
                </Button>
              </div>
            </>
          )}
          {step === "applied" && (
            <>
              <p>
                Try the rate-date check on three earlier fictional reviews
                before using it in the example.
              </p>
              <div className={styles.actions}>
                <Button type="button" onClick={() => show("past")}>
                  Try on past reviews
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => show("original")}
                >
                  Undo rate change
                </Button>
              </div>
            </>
          )}
          {step === "past" && (
            <>
              <p>These three reviews use fictional shipments.</p>
              <ul className={styles.evidenceList}>
                {historicalExamples.map(({ label, before, after }) => (
                  <li key={label}>
                    <strong>{label}</strong>
                    <span>
                      {before === after
                        ? `${money(before)} · Same total`
                        : `${money(before)} → ${money(after)}`}
                    </span>
                  </li>
                ))}
              </ul>
              <div className={styles.actions}>
                <Button type="button" onClick={() => show("future")}>
                  Use check in this example
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => show("applied")}
                >
                  Back to this review
                </Button>
              </div>
            </>
          )}
          {step === "future" && (
            <>
              <p>
                Future Northline reviews would use the revised rate on shipments
                from{" "}
                <time dateTime={northlineExampleRevision.effectiveFrom}>
                  {northlineExampleRevision.effectiveFrom}
                </time>
                .
              </p>
              <div className={styles.actions}>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => show("applied")}
                >
                  Turn off example check
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
      {exposure && (
        <details className={styles.details}>
          <summary>What would change this?</summary>
          <p>
            <strong>{money(exposure.disputeCents)}</strong> depends on the{" "}
            {exposure.rate.chargeType.toLowerCase()} rate for{" "}
            {exposure.rate.lane}. This is the largest disputed amount tied to
            one rate.
          </p>
          <RateSource rate={exposure.rate} />
          <p>{exposure.evidenceNeeded}</p>
        </details>
      )}
      <Calculation outcome={applied ? revised.preview : original} />
    </section>
  );
}
