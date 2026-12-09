import type { OutcomeRecord } from "./records";
import type {
  DeskRoute,
  DeskConfirmation,
  DraftDelivery,
  ReceivedApprovalDetails,
} from "./contracts";
export type OutcomeOverview = {
  cases: { id: string; version: number; goal: string; updatedAt: string }[];
  issuerCode: string | null;
  desk: { id: string; name: string } | null;
  routes: DeskRoute[];
  permissions: DeskRoute[];
  requests: (DeskConfirmation & {
    deliverable: DraftDelivery;
    objectId: string;
    createdAt: string;
    approvalDetails: ReceivedApprovalDetails | null;
  })[];
};
const api = "/api/workspace/agent-outcomes";
const approvalPending = "outcome_approval_pending";

class OutcomeRequestError extends Error {
  readonly reason?: string;

  constructor(message: string, reason?: string) {
    super(message);
    this.reason = reason;
  }
}

function isApprovalPending(error: unknown) {
  return (
    error instanceof OutcomeRequestError && error.reason === approvalPending
  );
}

function waitForRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

// The caller captures one approval command. A native-pending response is the
// only signal that lets this client continue it without another click.
export async function followOutcomeApproval<T>(
  submit: (signal: AbortSignal) => Promise<T>,
  onPending: () => void,
  signal: AbortSignal,
  wait = waitForRetry,
): Promise<T> {
  signal.throwIfAborted();
  try {
    const result = await submit(signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (!isApprovalPending(error)) throw error;
  }

  const timeout = AbortSignal.timeout(120_000);
  const bounded = AbortSignal.any([signal, timeout]);
  onPending();
  try {
    for (const ms of [
      2500, 5000, 8000, 10000, 12000, 15000, 15000, 15000, 15000, 15000,
    ]) {
      await wait(ms, bounded);
      bounded.throwIfAborted();
      try {
        const result = await submit(bounded);
        bounded.throwIfAborted();
        return result;
      } catch (error) {
        bounded.throwIfAborted();
        if (!isApprovalPending(error)) throw error;
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!timeout.aborted) throw error;
  }

  throw new Error(
    "Dual has not confirmed this approval yet. You can check the same approval again.",
  );
}
async function result<T>(url: string, opts: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
    ...opts,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null || data?.reason === approvalPending)
    throw new OutcomeRequestError(
      data?.error ?? "The workspace request could not be confirmed. Try again.",
      typeof data?.reason === "string" ? data.reason : undefined,
    );
  return data as T;
}
export function readOverview(workspaceId: string, signal?: AbortSignal) {
  return result<OutcomeOverview>(
    api + "?" + new URLSearchParams({ expectedWorkspaceId: workspaceId }),
    { signal },
  );
}
export function readSavedOutcome(
  workspaceId: string,
  caseId: string,
  version?: number,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({
    expectedWorkspaceId: workspaceId,
    caseId,
  });
  if (version) params.set("version", String(version));
  return result<{ record: OutcomeRecord }>(api + "?" + params, { signal });
}
export function sendOutcome<T>(
  workspaceId: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return result<T>(api, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, expectedWorkspaceId: workspaceId }),
    signal,
  });
}
