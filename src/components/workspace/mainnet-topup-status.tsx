"use client";

import { useCallback, useEffect, useState } from "react";

import { formatFundingDollars } from "@/components/workspace/mainnet-funding-quote";
import {
  readTopupState,
  topupStateLabel,
  type TopupReference,
} from "@/components/workspace/mainnet-topup-state";
import {
  CopyValue,
  formatDateTime,
  RefreshButton,
  useConsoleData,
} from "@/components/workspace/workspace-ui";

export function MainnetTopupStatus({
  reference,
  refreshBalance,
}: {
  reference: TopupReference;
  refreshBalance: () => void;
}) {
  const path = `/api/workspace/funding/card-quote/${encodeURIComponent(reference.id)}?${new URLSearchParams({ organizationId: reference.organizationId })}`;
  const pick = useCallback(
    (payload: unknown) => {
      const topup = readTopupState(payload, reference);
      return topup ? { topup, checkedAt: Date.now() } : null;
    },
    [reference],
  );
  const { state, refresh: refreshStatus } = useConsoleData(
    "card funding status",
    pick,
    path,
  );
  const check = useCallback(() => {
    refreshStatus();
    refreshBalance();
  }, [refreshBalance, refreshStatus]);

  useEffect(() => {
    function restore(event: PageTransitionEvent) {
      if (event.persisted) check();
    }
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", restore);
    };
  }, [check]);

  const checking =
    state.status === "loading" ||
    (state.status === "ready" && state.refreshing);
  const result = state.status === "ready" ? state.data : null;
  const [expiryCheckedAt, setExpiryCheckedAt] = useState(0);
  const expiresAt =
    result?.topup.state === "quoted" ? result.topup.expiresAt : null;
  const lastRead = result?.checkedAt ?? 0;

  useEffect(() => {
    if (!expiresAt || expiresAt <= lastRead) return;
    const timer = window.setTimeout(
      () => setExpiryCheckedAt(Date.now()),
      Math.min(Math.max(expiresAt - Date.now(), 0), 2_147_483_647),
    );
    return () => window.clearTimeout(timer);
  }, [expiresAt, lastRead]);

  const stateLabel =
    result &&
    topupStateLabel(result.topup, Math.max(lastRead, expiryCheckedAt));

  return (
    <section
      aria-labelledby="mainnet-topup-status"
      className="space-y-3 border-t border-(--border) pt-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-bold" id="mainnet-topup-status">
            Latest card top-up
          </h3>
          <p className="text-sm tabular-nums">
            {formatFundingDollars(reference.usdAmountCents)}
          </p>
          <CopyValue label="top-up reference" value={reference.id} />
        </div>
        <RefreshButton busy={checking} label="Check top-up" onRefresh={check} />
      </div>
      <div className="space-y-1 text-sm text-(--secondary)" role="status">
        {checking ? (
          <p>Checking top-up status…</p>
        ) : result ? (
          <>
            <p>
              Status reported by Dual ·{" "}
              <strong className="text-(--fg)">{stateLabel}</strong>
            </p>
            {result.topup.paidAt && (
              <p>
                Paid on{" "}
                <time dateTime={new Date(result.topup.paidAt).toISOString()}>
                  {formatDateTime(result.topup.paidAt)}
                </time>
              </p>
            )}
            {result.topup.depositedAt && (
              <p>
                Credited on{" "}
                <time
                  dateTime={new Date(result.topup.depositedAt).toISOString()}
                >
                  {formatDateTime(result.topup.depositedAt)}
                </time>
              </p>
            )}
          </>
        ) : (
          <p>
            Top-up status is unavailable. Check again to confirm it with Dual.
          </p>
        )}
      </div>
    </section>
  );
}
