import type {
  analyzeReviewBatch,
  previewRateRevision,
  RateRule,
  ReviewBatch,
} from "./analysis.ts";

export const reviewWatchCadence = {
  weekday: "Friday",
  time: "09:00",
  timeZone: "UTC",
} as const;
export const pastReviewLimit = 25;

export type ReviewOutcome = ReturnType<typeof analyzeReviewBatch>;
export type RateRevisionPreview = ReturnType<typeof previewRateRevision>;

export type ReviewSummary = {
  id: string;
  version: number;
  label: string;
  carrier: string;
  createdAt: string;
  shipmentCount: number;
  disputedShipmentCount: number;
  disputeCents: number;
  unratedCount: number;
};

export type StoredReview = ReviewSummary & {
  originalBatch: ReviewBatch;
  batch: ReviewBatch;
  outcome: ReviewOutcome;
  revisions: {
    version: number;
    rate: RateRule | null;
    restoredFromVersion: number | null;
    createdAt: string;
    disputeCents: number;
    disputedShipmentCount: number;
  }[];
};

export type PriorBatchImpact = {
  id: string;
  version: number;
  label: string;
  currentDisputeCents: number;
  previewDisputeCents: number;
  disputeDeltaCents: number;
  affectedRows: number;
};

export type ReviewPreview = {
  preview: RateRevisionPreview;
  previewToken: string;
  previousBatches: PriorBatchImpact[];
  previousBatchesTruncated: boolean;
};

export type StandingReviewRule = {
  carrier: string;
  rate: RateRule;
  sourceBatchId: string;
  sourceVersion: number;
  createdAt: string;
  disabledAt: string | null;
};

export type ReviewWatchStatus = "active" | "paused" | "disabled";

export type ReviewWatchResult = {
  watchId: string;
  scheduledFor: string;
  checkedAt: string;
  status: "missing_source" | "clear" | "flagged";
  budgetCents: number;
  spendCents: 0;
  thresholdCents: number;
  batchCount: number;
  flaggedBatches: ReviewSummary[];
  comparisons: {
    batch: ReviewSummary;
    priorDisputeCents: number | null;
    deltaCents: number | null;
  }[];
  alertId: string | null;
};

export type ReviewWatch = {
  id: string;
  version: number;
  carrier: string;
  status: ReviewWatchStatus;
  thresholdCents: number;
  budgetCents: number;
  nextRunAt: string | null;
  latestResult: ReviewWatchResult | null;
};

export type ReviewOverview = {
  batches: ReviewSummary[];
  rules: StandingReviewRule[];
  watches: ReviewWatch[];
};
