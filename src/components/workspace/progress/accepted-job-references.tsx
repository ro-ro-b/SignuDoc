"use client";

import type { ProgressView } from "@/lib/workspace-progress/display";
import type {
  ProgressRef,
  ProgressResult,
} from "@/lib/workspace-progress/types";
import { ReferenceDetails, RelatedItems } from "./evidence";
import type { useProgressRead } from "./use-progress-read";
import styles from "./progress.module.css";

function referenceKey({ kind, label, value }: ProgressRef) {
  return `${kind}:${label}:${value}`;
}

export function AcceptedJobReferences({
  progress,
  network,
  initialView,
}: {
  progress: ReturnType<typeof useProgressRead>;
  network: ProgressResult["network"];
  initialView?: ProgressView;
}) {
  const { data, status, refresh } = progress;
  if (status === "error")
    return (
      <p className={styles.notice} role="alert">
        Job references could not be loaded.{" "}
        <button className={styles.textButton} type="button" onClick={refresh}>
          Try again
        </button>
      </p>
    );
  if (!data)
    return (
      <p className={styles.notice} role="status">
        Reading job references…
      </p>
    );

  const { record, related = [] } = data;
  const receipt =
    record.steps.find(
      (step) => step.id === "receipt" && step.state === "complete",
    )?.refs ?? [];
  const receiptKeys = new Set(receipt.map(referenceKey));
  const refs = record.refs.filter((ref) => !receiptKeys.has(referenceKey(ref)));
  const seen = new Set(record.refs.map(referenceKey));
  const earlierRefs = record.steps.flatMap((step) =>
    step.refs.filter((ref) => {
      const key = referenceKey(ref);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  );
  const map = initialView === "map";
  const relatedItems = (
    <RelatedItems items={related} kind="job" initiallyOpen={map} />
  );

  return (
    <div className={styles.disclosures}>
      {map && relatedItems}
      <ReferenceDetails
        title="Job references"
        refs={refs}
        network={network}
        initiallyOpen={map && !related.length}
      />
      <ReferenceDetails
        title="Published Dual receipt"
        refs={receipt}
        network={network}
      />
      <ReferenceDetails
        title="Earlier quotes and deliveries"
        refs={earlierRefs}
        network={network}
      />
      {!map && relatedItems}
    </div>
  );
}
