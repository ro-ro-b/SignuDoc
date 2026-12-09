"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, ChevronRight, RefreshCw, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import type {
  ReviewOverview,
  ReviewSummary,
  ReviewWatch,
  StandingReviewRule,
  StoredReview,
} from "@/lib/agent-reviews/contracts";
import { ExampleFreightReview } from "./example-freight-review";
import { FreightWatch } from "./freight-watch";
import { ImportFreightReview } from "./import-freight-review";
import { PrivateFreightReview } from "./private-freight-review";
import {
  loadReviewOverview,
  loadStoredReview,
  ReviewRequestError,
  submitReviewMutation,
  type MutationAction,
  type MutationCommands,
  type MutationResults,
} from "./review-client";
import { money, RateSource, time } from "./review-evidence";
import styles from "./freight-review.module.css";

type Mutation = (signal: AbortSignal) => Promise<void>;

function summaryFor({
  id,
  version,
  label,
  carrier,
  createdAt,
  shipmentCount,
  disputedShipmentCount,
  disputeCents,
  unratedCount,
}: StoredReview): ReviewSummary {
  return {
    id,
    version,
    label,
    carrier,
    createdAt,
    shipmentCount,
    disputedShipmentCount,
    disputeCents,
    unratedCount,
  };
}

function standingRuleKey(rule: StandingReviewRule) {
  return JSON.stringify([
    rule.carrier.toLowerCase(),
    rule.rate.lane.toLowerCase(),
    rule.rate.chargeType.toLowerCase(),
    rule.rate.effectiveFrom,
  ]);
}

function ReviewHistory({
  batches,
  loading,
  disabled,
  selected,
  error,
  refresh,
  open,
}: {
  batches?: ReviewSummary[];
  loading: boolean;
  disabled: boolean;
  selected?: string;
  error?: string;
  refresh: () => void;
  open: (id: string) => void;
}) {
  return (
    <section
      className={styles.card}
      id="freight-history"
      aria-labelledby="freight-history-heading"
      aria-busy={loading}
    >
      <div className={styles.splitHeader}>
        <div>
          <h2 id="freight-history-heading">Private review history</h2>
          <p className={styles.intro}>
            Open a shipment batch to see its saved result and rate changes.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          disabled={loading}
          onClick={refresh}
        >
          <RefreshCw aria-hidden="true" />{" "}
          {loading ? "Loading…" : "Refresh history and watches"}
        </Button>
      </div>
      {error && (
        <p className={styles.warning} role="alert">
          {error}
        </p>
      )}
      {batches?.length ? (
        <ul className={styles.historyList}>
          {batches.map((batch) => (
            <li key={batch.id}>
              <button
                type="button"
                className={styles.historyButton}
                aria-current={selected === batch.id ? "true" : undefined}
                aria-controls={
                  selected === batch.id ? "freight-review-detail" : undefined
                }
                disabled={disabled}
                onClick={() => open(batch.id)}
              >
                <div>
                  <strong>{batch.label}</strong>
                  <span className={styles.rowMeta}>
                    {batch.carrier} ·{" "}
                    <time dateTime={batch.createdAt}>
                      {time(batch.createdAt)} UTC
                    </time>
                  </span>
                </div>
                <span className={styles.historyValue}>
                  {money(batch.disputeCents)}{" "}
                  <ChevronRight aria-hidden="true" size={16} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        batches && <p className={styles.note}>No imported batches yet.</p>
      )}
    </section>
  );
}

export function FreightReviewWorkspace({
  workspaceId,
  workspaceName,
}: {
  workspaceId: string;
  workspaceName: string;
}) {
  const [overview, setOverview] = useState<ReviewOverview>();
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [overviewError, setOverviewError] = useState<string>();
  const [review, setReview] = useState<StoredReview>();
  const [opening, setOpening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();
  const [scopeChanged, setScopeChanged] = useState(false);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const overviewRequest = useRef<AbortController | null>(null);
  const detailRequest = useRef<AbortController | null>(null);
  const mutationRequest = useRef<AbortController | null>(null);
  const pendingMutation = useRef<Mutation | null>(null);

  const clearPrivateData = useCallback(() => {
    overviewRequest.current?.abort();
    detailRequest.current?.abort();
    mutationRequest.current?.abort();
    pendingMutation.current = null;
    setOverview(undefined);
    setReview(undefined);
    setScopeChanged(true);
  }, []);

  const refresh = useCallback(async () => {
    overviewRequest.current?.abort();
    const controller = new AbortController();
    overviewRequest.current = controller;
    try {
      const data = await loadReviewOverview(workspaceId, controller.signal);
      if (!controller.signal.aborted) setOverview(data);
    } catch (reason) {
      if (!controller.signal.aborted) {
        if (reason instanceof ReviewRequestError && reason.invalidScope) {
          clearPrivateData();
          return;
        }
        setOverviewError(
          reason instanceof Error
            ? reason.message
            : "Private review history could not load.",
        );
      }
    } finally {
      if (!controller.signal.aborted) setOverviewLoading(false);
    }
  }, [clearPrivateData, workspaceId]);

  useEffect(() => {
    const launch = new AbortController();
    queueMicrotask(() => {
      if (!launch.signal.aborted) void refresh();
    });
    return () => {
      launch.abort();
      overviewRequest.current?.abort();
      detailRequest.current?.abort();
      mutationRequest.current?.abort();
    };
  }, [refresh]);

  function refreshOverview() {
    setOverviewLoading(true);
    setOverviewError(undefined);
    void refresh();
  }

  function showReview(next: StoredReview, focus = true) {
    setReview(next);
    if (focus) requestAnimationFrame(() => detailHeading.current?.focus());
  }

  async function openReview(id: string, focus = true) {
    if (scopeChanged || mutationRequest.current || pendingMutation.current)
      return;
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    setOpening(true);
    setError(undefined);
    try {
      const { review } = await loadStoredReview(
        workspaceId,
        id,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (review.id !== id)
        throw new Error("The requested review could not be confirmed.");
      showReview(review, focus);
    } catch (reason) {
      if (!controller.signal.aborted) {
        if (reason instanceof ReviewRequestError && reason.invalidScope) {
          clearPrivateData();
          return;
        }
        setError(
          reason instanceof Error
            ? reason.message
            : "The saved review could not load.",
        );
      }
    } finally {
      if (!controller.signal.aborted) {
        detailRequest.current = null;
        setOpening(false);
      }
    }
  }

  async function execute(operation: Mutation) {
    if (scopeChanged || mutationRequest.current || detailRequest.current)
      return false;
    const controller = new AbortController();
    mutationRequest.current = controller;
    setBusy(true);
    setError(undefined);
    setStatus(undefined);
    try {
      await operation(controller.signal);
      if (controller.signal.aborted) return false;
      pendingMutation.current = null;
      setRetry(false);
      refreshOverview();
      return true;
    } catch (reason) {
      if (controller.signal.aborted) return false;
      if (reason instanceof ReviewRequestError && reason.invalidScope) {
        clearPrivateData();
        return false;
      }
      const uncertain =
        reason instanceof ReviewRequestError && reason.uncertain;
      pendingMutation.current = uncertain ? operation : null;
      setRetry(uncertain);
      setError(
        uncertain
          ? "The workspace could not confirm the last action. Check it again before making another change."
          : reason instanceof Error
            ? reason.message
            : "The workspace could not save this change.",
      );
      return false;
    } finally {
      if (!controller.signal.aborted) {
        mutationRequest.current = null;
        setBusy(false);
      }
    }
  }

  function run<Action extends MutationAction>(
    command: MutationCommands[Action] & { action: Action },
    accept: (response: MutationResults[Action]) => void,
    successMessage: string,
  ) {
    if (pendingMutation.current) return Promise.resolve(false);
    const requestId = crypto.randomUUID();
    return execute(async (signal) => {
      const data = await submitReviewMutation<Action>(
        workspaceId,
        requestId,
        command,
        signal,
      );
      if (signal.aborted) return;
      accept(data);
      setStatus(successMessage);
    });
  }

  function updateReview(next: StoredReview) {
    setOverview((current) => {
      if (!current) return current;
      const summary = summaryFor(next);
      const exists = current.batches.some(({ id }) => id === next.id);
      return {
        ...current,
        batches: exists
          ? current.batches.map((batch) =>
              batch.id === next.id ? summary : batch,
            )
          : [summary, ...current.batches],
      };
    });
    showReview(next);
  }

  function updateRule(next: StandingReviewRule) {
    setOverview(
      (current) =>
        current && {
          ...current,
          rules: [
            ...current.rules.filter(
              (rule) => standingRuleKey(rule) !== standingRuleKey(next),
            ),
            next,
          ],
        },
    );
  }

  function updateWatch(next: ReviewWatch) {
    setOverview((current) => {
      if (!current) return current;
      const exists = current.watches.some(({ id }) => id === next.id);
      return {
        ...current,
        watches: exists
          ? current.watches.map((watch) =>
              watch.id === next.id ? next : watch,
            )
          : [...current.watches, next],
      };
    });
  }

  const disabled = busy || retry || opening || scopeChanged;
  const rules = overview?.rules ?? [];
  const selectedRule =
    review &&
    rules.find(
      (rule) =>
        rule.sourceBatchId === review.id &&
        rule.sourceVersion === review.version,
    );

  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <div>
          <h1>Freight charge review</h1>
          {!scopeChanged && (
            <p>
              Check carrier rates, see what changes a dispute and save the
              result in {workspaceName}.
            </p>
          )}
        </div>
        {!scopeChanged && (
          <div className={styles.headerActions}>
            <Button asChild variant="outline">
              <a href="#freight-import">
                <Upload aria-hidden="true" /> Import a batch
              </a>
            </Button>
            <Button asChild variant="ghost">
              <a href="#freight-history">
                Private history <ArrowDown aria-hidden="true" />
              </a>
            </Button>
          </div>
        )}
      </header>
      {scopeChanged && (
        <div className={styles.card}>
          <p className={styles.warning} role="alert">
            Reopen freight reviews to restore access to the workspace you are
            signed in to.
          </p>
          <div className={styles.actions}>
            <Button
              type="button"
              variant="outline"
              onClick={() => window.location.reload()}
            >
              Reopen freight reviews
            </Button>
          </div>
        </div>
      )}
      {!scopeChanged && (
        <div className={styles.feedback}>
          <p role="status">
            {busy
              ? "Saving in your workspace…"
              : opening
                ? "Opening saved review…"
                : status}
          </p>
          {error && (
            <p className={styles.warning} role="alert">
              {error}
            </p>
          )}
          {retry && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                const operation = pendingMutation.current;
                if (operation) void execute(operation);
              }}
            >
              Check last action again
            </Button>
          )}
        </div>
      )}
      {review && !scopeChanged && (
        <section
          id="freight-review-detail"
          className={styles.card}
          aria-labelledby="freight-detail-heading"
          aria-busy={opening || busy}
        >
          <div className={styles.splitHeader}>
            <h2 id="freight-detail-heading" ref={detailHeading} tabIndex={-1}>
              {review.label}
            </h2>
            <Button
              type="button"
              variant="outline"
              disabled={disabled}
              onClick={() => void openReview(review.id, false)}
            >
              <RefreshCw aria-hidden="true" /> Refresh this review
            </Button>
          </div>
          <PrivateFreightReview
            key={`${review.id}:${review.version}`}
            workspaceId={workspaceId}
            review={review}
            rule={selectedRule}
            disabled={disabled}
            run={run}
            onChange={updateReview}
            onRule={updateRule}
            onScopeChange={clearPrivateData}
          />
        </section>
      )}
      {review || Boolean(overview?.batches.length) ? (
        <details className={styles.details}>
          <summary>Try the fictional Northline example</summary>
          <ExampleFreightReview />
        </details>
      ) : (
        <ExampleFreightReview />
      )}
      {!scopeChanged && (
        <ImportFreightReview
          disabled={disabled}
          run={run}
          onImport={updateReview}
        />
      )}
      {!scopeChanged && (
        <ReviewHistory
          batches={overview?.batches}
          loading={overviewLoading}
          error={overviewError}
          disabled={busy || retry}
          selected={review?.id}
          refresh={refreshOverview}
          open={(id) => void openReview(id)}
        />
      )}
      {rules.length > 0 && (
        <section
          className={styles.card}
          aria-labelledby="freight-rules-heading"
        >
          <h2 id="freight-rules-heading">Future carrier checks</h2>
          {rules.map((rule) => (
            <section
              key={standingRuleKey(rule)}
              className={styles.cardSection}
              aria-label={`Future check for ${rule.carrier}`}
            >
              <h3>{rule.carrier}</h3>
              <p>
                {rule.rate.lane} · {rule.rate.chargeType} ·{" "}
                {money(rule.rate.amountCents)} ·{" "}
                {rule.disabledAt ? "Off" : "Active"}
              </p>
              <RateSource rate={rule.rate} />
              {!rule.disabledAt && (
                <div className={styles.actions}>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={disabled}
                    onClick={() =>
                      void run(
                        {
                          action: "disable-rule",
                          sourceBatchId: rule.sourceBatchId,
                          sourceVersion: rule.sourceVersion,
                        },
                        ({ rule }) => updateRule(rule),
                        "Future carrier check turned off.",
                      )
                    }
                  >
                    Turn off future check
                  </Button>
                </div>
              )}
            </section>
          ))}
        </section>
      )}
      {overview && (
        <FreightWatch
          watches={overview.watches}
          carriers={overview.batches.map(({ carrier }) => carrier)}
          disabled={disabled}
          run={run}
          onWatch={updateWatch}
        />
      )}
    </div>
  );
}
