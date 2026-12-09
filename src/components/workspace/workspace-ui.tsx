"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import { useRouter } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  FlaskConical,
  Lock,
  RefreshCw,
} from "lucide-react";

import { formatRoundedAmount } from "@/lib/dual-workspace/amount";
import type { OverviewData, SectionState } from "@/lib/dual-workspace/console";
import { DUAL_MAINNET_ORIGIN, DUAL_SANDBOX_ORIGIN, TEST_CURRENCY } from "@/lib/dual-workspace/protocol";
import type { WorkspaceRole } from "@/lib/dual-workspace/store";
import { cn } from "@/lib/cn";

// The signed-in person's role, for showing only what they may do. The
// server checks every request for itself; this only hides buttons.
const WorkspaceRoleContext = createContext<WorkspaceRole>("member");

const MainnetSigningContext = createContext(false);
const StatementIssuerContext = createContext(false);

export function useStatementIssuerAvailable() {
  return useContext(StatementIssuerContext);
}

export function useMainnetSigning() {
  return useContext(MainnetSigningContext);
}

export function useWorkspacePublicOrigin() {
  return useMainnetSigning() ? DUAL_MAINNET_ORIGIN : DUAL_SANDBOX_ORIGIN;
}

export function WorkspaceRoleProvider({
  children,
  role,
  mainnet = false,
  statementIssuer = false,
}: {
  mainnet?: boolean;
  statementIssuer?: boolean;
  children: ReactNode;
  role: WorkspaceRole;
}) {
  return (
    <WorkspaceRoleContext.Provider value={role}>
      <MainnetSigningContext.Provider value={mainnet}>
        <StatementIssuerContext.Provider value={statementIssuer}>
          {children}
        </StatementIssuerContext.Provider>
      </MainnetSigningContext.Provider>
    </WorkspaceRoleContext.Provider>
  );
}

/** The workspace's owner sends, edits, invites and funds; members look. */
export function useIsWorkspaceOwner(): boolean {
  return useContext(WorkspaceRoleContext) === "owner";
}

// Small pieces the workspace pages share: the Sandbox marker, exact
// amounts, copyable identifiers, honest section states, and the hook that
// reads one part of the console from the app's own server.

const dateTimeFormatter = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
});

const timeFormatter = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

export function formatDateTime(at: number | null): string {
  return at === null ? "Not known" : dateTimeFormatter.format(new Date(at));
}

export function formatTime(at: number): string {
  return timeFormatter.format(new Date(at));
}

/** "Sandbox" as a marker the eye learns: amber means test network. */
export function SandboxChip({ className }: { className?: string }) {
  return (
    <span className={cn("pill pill-warning", className)}>
      <FlaskConical
        aria-hidden="true"
        className="size-3.5"
        strokeWidth={2.25}
      />
      Sandbox
    </span>
  );
}

export type DisplayAmountLike = {
  baseUnits: string;
  display: string;
  negative: boolean;
  zero: boolean;
};

/** Rounded summaries expose the exact amount in the tooltip. */
export function Amount({
  amount,
  size = "md",
  currency,
  rounding,
  fixedDecimals,
}: {
  currency?: string;
  fixedDecimals?: boolean;
  rounding?: "nearest" | "up";
  amount: DisplayAmountLike;
  size?: "lg" | "md" | "sm";
}) {
  const mainnet = useMainnetSigning();
  return (
    <span
      className={cn(
        "inline-flex flex-wrap items-baseline gap-x-2 font-extrabold tabular-nums tracking-[-0.03em] text-(--fg)",
        size === "lg" && "text-[clamp(2.25rem,6vw,3.25rem)] leading-none",
        size === "md" && "text-xl",
        size === "sm" && "text-sm font-bold tracking-normal",
      )}
    >
      <span className="break-all" title={rounding ? amount.display : undefined}>
        {rounding ? formatRoundedAmount(amount.baseUnits, rounding, fixedDecimals) : amount.display}
      </span>
      <span
        className={cn(
          "font-bold tracking-normal text-(--secondary)",
          size === "lg" ? "text-base sm:text-lg" : "text-[0.8125rem]",
        )}
      >
        {dualLabel(currency ?? (mainnet ? "DUAL" : TEST_CURRENCY))}
      </span>
    </span>
  );
}

export function BaseUnits({ amount }: { amount: DisplayAmountLike }) {
  return (
    <details className="group text-[0.8125rem] text-(--tertiary)">
      <summary className="w-fit cursor-pointer rounded-md font-semibold text-(--secondary) underline-offset-4 hover:underline"><DualText>
        Exact value from Dual
      </DualText></summary>
      <p className="mt-2 leading-5">
        <code className="break-all font-mono text-[0.8125rem] text-(--fg)">
          {amount.baseUnits}
        </code>{" "}<DualText>
        base units (18 decimals), exactly as Dual sent it.
      </DualText></p>
    </details>
  );
}

function middleEllipsis(value: string, keep = 6): string {
  return value.length <= keep * 2 + 3
    ? value
    : `${value.slice(0, keep)}…${value.slice(-keep)}`;
}

/** An identifier, shortened in the middle, with a copy button. */
export function CopyValue({
  full = false,
  label,
  value,
}: {
  full?: boolean;
  label: string;
  value: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) {
        clearTimeout(timer.current);
      }
    },
    [],
  );

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);

      if (timer.current) {
        clearTimeout(timer.current);
      }

      timer.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
      <code
        className="min-w-0 truncate font-mono text-[0.8125rem] text-(--fg)"
        title={value}
      >
        {full ? value : middleEllipsis(value)}
      </code>
      <button
        aria-label={copied ? `${label} copied` : `Copy ${label}`}
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-(--secondary) transition hover:bg-(--hover) hover:text-(--fg)"
        onClick={() => void copy()}
        type="button"
      >
        {copied ? (
          <Check aria-hidden="true" className="size-3.5" />
        ) : (
          <Copy aria-hidden="true" className="size-3.5" />
        )}
      </button>
      <span aria-live="polite" className="sr-only">
        {copied ? `${label} copied` : ""}
      </span>
    </span>
  );
}

/** Why a part of the console has nothing to show, said plainly. */
export function SectionMessage({
  section,
}: {
  section: Exclude<SectionState<unknown>, { state: "ok" }>;
}) {
  const forbidden = section.state === "forbidden";
  const Icon = forbidden ? Lock : AlertTriangle;

  return (
    <div
      className={cn(
        "flex items-start gap-3 rounded-2xl px-4 py-3.5 text-sm leading-6",
        forbidden
          ? "bg-(--surface) text-(--secondary)"
          : "bg-(--warning-soft) text-(--warning)",
      )}
      role="status"
    >
      <Icon aria-hidden="true" className="mt-1 size-4 shrink-0" />
      <p>{dualLabel(section.message)}</p>
    </div>
  );
}

export function RefreshButton({
  busy,
  label = "Refresh",
  onRefresh,
}: {
  busy: boolean;
  label?: string;
  onRefresh: () => void;
}) {
  return (
    <button
      aria-busy={busy}
      className="btn-quiet"
      disabled={busy}
      onClick={onRefresh}
      type="button"
    >
      <RefreshCw
        aria-hidden="true"
        className={cn("size-4", busy && "motion-safe:animate-spin")}
      />
      {dualLabel(busy ? "Reading Dual…" : label)}
    </button>
  );
}

export function ReadAt({ at }: { at: number }) {
  return (
    <p className="text-xs text-(--tertiary)">
      Last checked at {formatTime(at)}
    </p>
  );
}

export function EmptyState({
  action,
  body,
  title,
}: {
  action?: ReactNode;
  body: string;
  title: string;
}) {
  return (
    <div className="well flex flex-col items-start gap-3 px-5 py-6 sm:px-6">
      <div className="space-y-1">
        <p className="text-[0.9375rem] font-bold text-(--fg)">{dualLabel(title)}</p>
        <p className="max-w-xl text-sm leading-6 text-(--secondary)">{dualLabel(body)}</p>
      </div>
      {action}
    </div>
  );
}

export function PanelSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div aria-hidden="true" className="space-y-3">
      {Array.from({ length: rows }).map((_, index) => (
        <div
          className="h-4 animate-pulse rounded-full bg-[#eeeff4]"
          key={index}
          style={{ width: `${String(92 - index * 14)}%` }}
        />
      ))}
    </div>
  );
}

type LoadState<T> =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { data: T; refreshing: boolean; status: "ready" };

/**
 * Reads one part of the console from this app's own server, which reads
 * Dual. A session that has ended goes back to sign-in; one that never
 * finished setting up goes back to the setup steps.
 */
export function useConsoleData<T>(
  section: string,
  pick: (payload: unknown) => T | null,
  path = `/api/workspace/console/${section}`,
): { refresh: () => void; replace: (data: T) => void; state: LoadState<T> } {
  const router = useRouter();
  const [state, setState] = useState<LoadState<T>>({ status: "loading" });
  const [reads, setReads] = useState(0);

  useEffect(() => {
    const controller = new AbortController();

    fetch(path, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json().catch(() => null)) as {
          code?: string;
          error?: string;
        } | null;

        if (controller.signal.aborted) return;
        if (response.status === 401) {
          router.replace("/workspace/start?mode=sign-in&ended=1");
          return;
        }

        if (response.status === 409 && payload?.code === "wrong_step") {
          router.replace("/workspace/start");
          return;
        }

        const data = response.ok ? pick(payload) : null;

        if (data === null) {
          setState({
            message:
              payload?.error ??
              "This part of your workspace could not be read. Try again.",
            status: "error",
          });
          return;
        }

        setState({ data, refreshing: false, status: "ready" });
      })
      .catch(() => {
        if (controller.signal.aborted) {
          return;
        }

        setState({
          message: "The connection dropped before Dual answered. Try again.",
          status: "error",
        });
      });

    return () => controller.abort();
  }, [pick, reads, router, path]);

  const refresh = useCallback(() => {
    setState((current) =>
      current.status === "ready"
        ? { ...current, refreshing: true }
        : { status: "loading" },
    );
    setReads((count) => count + 1);
  }, []);

  const replace = useCallback((data: T) => {
    setState({ data, refreshing: false, status: "ready" });
  }, []);

  return { refresh, replace, state };
}

function pickOverview(payload: unknown): OverviewData | null {
  return typeof payload === "object" &&
    payload !== null &&
    "overview" in payload &&
    typeof payload.overview === "object" &&
    payload.overview !== null
    ? (payload.overview as OverviewData)
    : null;
}

export function useWorkspaceOverview() {
  return useConsoleData("overview", pickOverview);
}

export function LoadError({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <section className="panel flex flex-col gap-4 p-6 sm:p-8" role="alert">
      <div className="space-y-1.5">
        <h2 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)"><DualText>
          Dual did not answer
        </DualText></h2>
        <p className="max-w-xl text-sm leading-6 text-(--secondary)">
          {dualLabel(message)}
        </p>
      </div>
      <div>
        <button className="btn-quiet" onClick={onRetry} type="button">
          <RefreshCw aria-hidden="true" className="size-4" />
          Try again
        </button>
      </div>
    </section>
  );
}

/** POSTs JSON to a workspace route and returns its answer, whatever it is. */
export async function postWorkspace<T = Record<string, unknown>>(
  path: string,
  body: Record<string, unknown> = {},
): Promise<{
  data:
    | (T & {
        code?: string;
        detail?: Record<string, unknown>;
        error?: string;
        retryAfterSeconds?: number;
      })
    | null;
  ok: boolean;
  status: number;
}> {
  try {
    const response = await fetch(path, {
      body: JSON.stringify(body),
      cache: "no-store",
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const data = (await response.json().catch(() => null)) as
      | (T & {
          code?: string;
          detail?: Record<string, unknown>;
          error?: string;
          retryAfterSeconds?: number;
        })
      | null;

    return { data, ok: response.ok, status: response.status };
  } catch {
    return {
      data: {
        error: "The connection dropped before an answer came back. Try again.",
      } as T & { error: string },
      ok: false,
      status: 0,
    };
  }
}
