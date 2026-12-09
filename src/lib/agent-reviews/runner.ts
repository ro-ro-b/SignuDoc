import { getDb } from "../db/connection.ts";
import { identifyRetentionCaller } from "../retention-job.ts";
import type { EnvSource } from "../utils/env.ts";
import { reviewWatchCronEnabled } from "./runner-config.ts";
import { listDueReviewWatches, runDueReviewWatch } from "./store.ts";

const WATCH_LIMIT = 10;
const CONCURRENCY = 3;
const WORK_BUDGET_MS = 25_000;
const NO_STORE = { "Cache-Control": "private, no-store" };

const watchOperations = { getDb, listDueReviewWatches, runDueReviewWatch };
const emptyCounts = {
  attempted: 0,
  completed: 0,
  skipped: 0,
  failed: 0,
  unconfirmed: 0,
  deferred: 0,
  moreDue: false,
};

type RunSummary = typeof emptyCounts & {
  status: "ok" | "partial" | "lookup_failed" | "lookup_timed_out";
  retry: "next_scheduled_run" | null;
};

export async function runReviewWatchBatch(
  now: number,
  operations = watchOperations,
  workBudgetMs = WORK_BUDGET_MS,
): Promise<RunSummary> {
  const deadline = performance.now() + workBudgetMs;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed_out">((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve("timed_out");
    }, workBudgetMs);
  });

  async function selectDue() {
    try {
      const database = operations.getDb();
      const ids = await operations.listDueReviewWatches(
        database,
        now,
        WATCH_LIMIT + 1,
      );
      return { database, ids };
    } catch {
      return "failed" as const;
    }
  }

  try {
    const selection = await Promise.race([selectDue(), timedOut]);
    if (typeof selection === "string") {
      return {
        ...emptyCounts,
        status: selection === "failed" ? "lookup_failed" : "lookup_timed_out",
        retry: "next_scheduled_run",
      };
    }

    const { database, ids } = selection;
    const due = ids.slice(0, WATCH_LIMIT);
    const counts = { ...emptyCounts, moreDue: ids.length > due.length };

    async function checkDue() {
      while (
        counts.attempted < due.length &&
        !expired &&
        performance.now() < deadline
      ) {
        const watchId = due[counts.attempted++];
        try {
          const result = await operations.runDueReviewWatch(database, {
            watchId,
            now,
          });
          if (result) counts.completed++;
          else counts.skipped++;
        } catch {
          counts.failed++;
        }
      }
    }

    await Promise.race([
      Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, due.length) }, checkDue),
      ),
      timedOut,
    ]);
    counts.unconfirmed =
      counts.attempted - counts.completed - counts.skipped - counts.failed;
    counts.deferred = due.length - counts.attempted;
    const partial =
      counts.failed > 0 || counts.unconfirmed > 0 || counts.deferred > 0;

    // The next scan checks due slots again. The store atomically records
    // each slot and advances its due time, including an unconfirmed attempt
    // that commits after this response's deadline.
    return {
      ...counts,
      status: partial ? "partial" : "ok",
      retry: partial || counts.moreDue ? "next_scheduled_run" : null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function handleReviewWatchCron(
  request: Request,
  env: EnvSource = process.env,
  run = runReviewWatchBatch,
): Promise<Response> {
  if (!reviewWatchCronEnabled(env)) {
    return Response.json(
      { error: "Not found." },
      { headers: NO_STORE, status: 404 },
    );
  }

  // Accept only CRON_SECRET, even if the install also has a retention secret.
  const caller = identifyRetentionCaller(request.headers.get("authorization"), {
    CRON_SECRET: env.CRON_SECRET,
  });
  if (caller !== "authorized") {
    return Response.json(
      { error: "Unauthorized." },
      { headers: NO_STORE, status: 401 },
    );
  }

  const summary = await run(Date.now());
  return Response.json(summary, {
    headers: NO_STORE,
    status: summary.status === "ok" ? 200 : 503,
  });
}
