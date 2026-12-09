import { readReviewResponse } from "@/lib/agent-reviews/read-response";
import type { RateRule } from "@/lib/agent-reviews/analysis";
import type {
  ReviewOverview,
  ReviewPreview,
  ReviewWatch,
  ReviewWatchStatus,
  StandingReviewRule,
  StoredReview,
} from "@/lib/agent-reviews/contracts";

const endpoint = "/api/workspace/agent-reviews";

export type ImportCommand = {
  action: "import";
  label: string;
  carrier: string;
  shipmentsCsv: string;
  ratesCsv: string;
};

type ReviewCommand = { batchId: string; expectedVersion: number };

export type WatchCommand = {
  action: "watch";
  carrier: string;
  expectedVersion: number;
  status: ReviewWatchStatus;
  thresholdCents: number;
  budgetCents: number;
};

export type MutationCommands = {
  import: ImportCommand;
  save: ReviewCommand & {
    action: "save";
    rate: RateRule;
    previewToken: string;
    saveForFuture: false;
  };
  undo: ReviewCommand & { action: "undo" };
  adopt: ReviewCommand & { action: "adopt"; previewToken: string };
  "disable-rule": {
    action: "disable-rule";
    sourceBatchId: string;
    sourceVersion: number;
  };
  watch: WatchCommand;
};

export type MutationResults = {
  import: { review: StoredReview };
  save: { review: StoredReview };
  undo: { review: StoredReview };
  adopt: { rule: StandingReviewRule };
  "disable-rule": { rule: StandingReviewRule };
  watch: { watch: ReviewWatch };
};

export type MutationAction = keyof MutationCommands;

export type RunReviewMutation = <Action extends MutationAction>(
  command: MutationCommands[Action] & { action: Action },
  accept: (response: MutationResults[Action]) => void,
  successMessage: string,
) => Promise<boolean>;

export class ReviewRequestError extends Error {
  constructor(
    message: string,
    readonly uncertain = false,
    readonly invalidScope = false,
  ) {
    super(message);
  }
}

async function reviewRequest<T>(
  url: string,
  options: RequestInit,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = AbortSignal.timeout(20_000);
  let response: Response;
  try {
    response = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new ReviewRequestError(
      "The review request could not be confirmed.",
      true,
    );
  }
  if (response.status >= 500) {
    throw new ReviewRequestError(
      "Freight reviews are temporarily unavailable.",
      true,
    );
  }
  const data = (await readReviewResponse(response).catch(() => null)) as
    (T & { error?: string; code?: string }) | null;
  if (!response.ok) {
    throw new ReviewRequestError(
      data?.error ?? "The workspace could not complete this review request.",
      false,
      response.status === 401 ||
        response.status === 403 ||
        data?.code === "mismatch" ||
        data?.error ===
          "Open the freight review in the workspace you are signed in to.",
    );
  }
  if (data === null)
    throw new ReviewRequestError("The response could not be verified.", true);
  return data;
}

function query(workspaceId: string, batchId?: string) {
  const params = new URLSearchParams({ expectedWorkspaceId: workspaceId });
  if (batchId) params.set("batchId", batchId);
  return `${endpoint}?${params}`;
}

export function loadReviewOverview(workspaceId: string, signal: AbortSignal) {
  return reviewRequest<ReviewOverview>(query(workspaceId), {}, signal);
}

export function loadStoredReview(
  workspaceId: string,
  batchId: string,
  signal: AbortSignal,
) {
  return reviewRequest<{ review: StoredReview }>(
    query(workspaceId, batchId),
    {},
    signal,
  );
}

export function previewStoredReview(
  workspaceId: string,
  command: ReviewCommand & { rate: RateRule },
  signal: AbortSignal,
) {
  return reviewRequest<ReviewPreview>(
    endpoint,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "preview",
        expectedWorkspaceId: workspaceId,
        ...command,
      }),
    },
    signal,
  );
}

export function submitReviewMutation<Action extends MutationAction>(
  workspaceId: string,
  requestId: string,
  command: MutationCommands[Action] & { action: Action },
  signal: AbortSignal,
) {
  return reviewRequest<MutationResults[Action]>(
    endpoint,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...command,
        requestId,
        expectedWorkspaceId: workspaceId,
      }),
    },
    signal,
  );
}
