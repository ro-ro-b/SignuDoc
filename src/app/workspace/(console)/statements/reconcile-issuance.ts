import {
  readIssue,
  statementApi,
  type StatementIssue,
} from "./statement-input.ts";

const pendingDelays = [1_200, 2_500, 5_000];
// Allow the route's 60-second platform limit plus response transit time.
const requestTimeoutMs = 65_000;

function waitForRetry(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delay);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function reconcileStatementIssue(
  initial: StatementIssue,
  signal: AbortSignal,
  save: (issue: StatementIssue) => void,
  fetchIssue = fetch,
  wait = waitForRetry,
) {
  const { requestId, closingBalanceCents } = initial;
  const body = JSON.stringify({ requestId, closingBalanceCents });
  let reference = initial.reference;

  for (const delay of [0, ...pendingDelays]) {
    signal.throwIfAborted();
    if (delay) await wait(delay, signal);
    signal.throwIfAborted();

    const response = await fetchIssue(statementApi, {
      body,
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      method: "POST",
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    });
    if (response.status === 401 || response.status === 403) {
      return "session-required";
    }
    if (!response.ok) throw new Error("Statement issuance outcome uncertain");

    const payload = await response.json();
    const result = readIssue({ ...payload, requestId, closingBalanceCents });
    if (
      !result?.reference ||
      (reference && result.reference !== reference) ||
      response.status !== (result.status === "issued" ? 200 : 202)
    ) {
      throw new Error("Invalid statement issuance response");
    }

    signal.throwIfAborted();
    save(result);
    if (result.status === "issued") return "issued";
    reference = result.reference;
  }
  return "pending";
}
