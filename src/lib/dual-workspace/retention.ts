import { queryOne, type DbExecutor, type DbPool } from "../db/connection.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { senderPresence, type SenderPresence } from "../dual-tenant/authority.ts";
import { reviewWorkspaceOperation } from "../dual-tenant/workspace-operation-review.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { requireActiveWorkspace } from "./console.ts";
import { WorkspaceError } from "./protocol.ts";
import { workspaceNetwork } from "./protocol.ts";
import {
  readNativeRetentionReceipt,
  reconcileNativeRetention,
  setNativeRetentionPolicy,
  type NativeRetentionReceipt,
} from "./retention-native.ts";
import type { WorkspaceContext } from "./session.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Nothing is deleted within this many days of a period being chosen or changed. */
export const RETENTION_GRACE_DAYS = 30;

/** The periods an owner may choose, in days. */
export const RETENTION_PERIODS = [90, 365, 1095, 2555] as const;

export type RetentionPeriod = (typeof RETENTION_PERIODS)[number];

export const RETENTION_PERIOD_LABELS: Record<RetentionPeriod, string> = {
  90: "90 days",
  365: "1 year",
  1095: "3 years",
  2555: "7 years",
};

export function isRetentionPeriod(value: unknown): value is RetentionPeriod {
  return (
    typeof value === "number" &&
    (RETENTION_PERIODS as readonly number[]).includes(value)
  );
}

export type RetentionPolicy = {
  /** When the owner chose the current period; null when never chosen. */
  changedAt: number | null;
  /** Null keeps everything indefinitely. */
  periodDays: RetentionPeriod | null;
  /** 0 until a period is first chosen; raised on every change. */
  version: number;
};

const INDEFINITE: RetentionPolicy = {
  changedAt: null,
  periodDays: null,
  version: 0,
};

/**
 * When a finished agreement is due under a period, in milliseconds, or null
 * when it is kept indefinitely.
 */
export function retentionDueAt(
  policy: { changedAt: number; periodDays: number | null },
  finishedAt: number,
): number | null {
  if (policy.periodDays === null) {
    return null;
  }

  return Math.max(
    finishedAt + policy.periodDays * DAY_MS,
    policy.changedAt + RETENTION_GRACE_DAYS * DAY_MS,
  );
}

type PolicyStatus = "unconfigured" | "confirmed" | "pending";
type PolicyReference = { objectId: string; actionId: string; revision: number };

export type RetentionView = {
  available: boolean;
  changedAt: number | null;
  earliestDeletionAt: number | null;
  graceDays: number;
  options: Array<{ label: string; periodDays: RetentionPeriod | null }>;
  periodDays: RetentionPeriod | null;
  version: number;
  status: PolicyStatus;
  reference: PolicyReference | null;
};

async function policyTableExists(database: DbExecutor): Promise<boolean> {
  const result = await queryOne<{ present: boolean }>(
    database,
    "SELECT to_regclass('public.dual_retention_native') IS NOT NULL AS present",
  );
  return result?.present === true;
}

function policyOf(receipt: NativeRetentionReceipt | null): RetentionPolicy {
  if (!receipt) {
    return INDEFINITE;
  }
  return {
    changedAt: receipt.policy.effective_at - RETENTION_GRACE_DAYS * DAY_MS,
    periodDays: isRetentionPeriod(receipt.policy.duration_days)
      ? receipt.policy.duration_days
      : null,
    version: receipt.policy.revision,
  };
}

function viewOf(
  receipt: NativeRetentionReceipt | null,
  available: boolean,
  status: PolicyStatus,
): RetentionView {
  const current = policyOf(receipt);
  return {
    available,
    changedAt: current.changedAt,
    earliestDeletionAt:
      current.periodDays !== null && receipt
        ? receipt.policy.effective_at
        : null,
    graceDays: RETENTION_GRACE_DAYS,
    options: [
      { label: "Keep indefinitely", periodDays: null },
      ...RETENTION_PERIODS.map((periodDays) => ({
        label: RETENTION_PERIOD_LABELS[periodDays],
        periodDays,
      })),
    ],
    periodDays: current.periodDays,
    version: current.version,
    status,
    reference: receipt
      ? {
          objectId: receipt.objectId,
          actionId: receipt.actionId,
          revision: receipt.policy.revision,
        }
      : null,
  };
}

function policyContext(context: WorkspaceContext) {
  if (
    !("connect" in context.database) ||
    typeof context.database.connect !== "function"
  ) {
    throw new WorkspaceError(
      "not_ready",
      "A document retention database session is unavailable.",
      503,
    );
  }
  return tenantContextFrom(context.config, {
    database: context.database as DbPool,
    now: context.now,
    sleep: context.sleep,
    transport: context.transport,
    workspace: context,
  });
}

/** The owner sees the current or pending Dual policy. */
export async function readWorkspaceRetention(
  context: WorkspaceContext,
  owner: string | null | SenderPresence,
): Promise<RetentionView> {
  const { workspace } = owner !== null && typeof owner === "object" ? owner : await requireActiveWorkspace(context, owner);
  if (!(await policyTableExists(context.database))) {
    return viewOf(null, false, "unconfigured");
  }
  const setup = await queryOne<{
    templateDispatched: boolean;
    pendingRevision: number | null;
    confirmed: boolean;
  }>(
    context.database,
    `SELECT template_dispatched AS "templateDispatched", pending_revision AS "pendingRevision",
            current_receipt IS NOT NULL AS confirmed FROM dual_retention_native WHERE workspace_id = $1`,
    [workspace.id],
  );
  if (
    !setup ||
    (!setup.templateDispatched &&
      setup.pendingRevision === null &&
      !setup.confirmed)
  ) {
    return viewOf(null, true, "unconfigured");
  }

  const state = await reconcileNativeRetention(
    policyContext(context),
    workspace.id,
  );
  if (state.state === "confirmed") {
    return viewOf(state.receipt, true, "confirmed");
  }
  const cached = await readNativeRetentionReceipt(
    context.database,
    workspace.id,
  );
  return viewOf(cached, true, "pending");
}

function refusal(message: string, status = 400, field?: string) {
  return new WorkspaceError("invalid_request", message, status, {
    detail: field ? { fieldErrors: { [field]: message } } : null,
  });
}

export async function chooseWorkspaceRetention(
  context: WorkspaceContext,
  owner: string | null | SenderPresence,
  input: { confirm: unknown; periodDays: unknown; version: unknown; mainnetReviewSha256?: unknown },
): Promise<{ message: string; retention: RetentionView; mainnetReview?: { digest: string; summary: string } }> {
  const periodDays =
    input.periodDays === null
      ? null
      : isRetentionPeriod(input.periodDays)
        ? input.periodDays
        : undefined;
  if (periodDays === undefined) {
    throw refusal("Choose one of the periods offered.", 400, "periodDays");
  }
  if (periodDays !== null && input.confirm !== true) {
    throw refusal(
      "Confirm the deletion rule to choose this period.",
      400,
      "confirm",
    );
  }
  if (
    typeof input.version !== "number" ||
    !Number.isSafeInteger(input.version) ||
    input.version < 0
  ) {
    throw refusal("Reload the page and choose again.");
  }

  const current = await readWorkspaceRetention(context, owner);
  if (!current.available) {
    throw new WorkspaceError(
      "not_ready",
      "Document retention is temporarily unavailable.",
      503,
    );
  }
  if (current.status === "pending") {
    return {
      message:
        "The current Dual policy is awaiting confirmation. Refresh to check its status.",
      retention: current,
    };
  }
  if (current.version !== input.version) {
    throw refusal(
      "The retention period changed in another window. Review it and choose again.",
      409,
    );
  }
  if (current.periodDays === periodDays) {
    return {
      message: "This retention period is already in effect.",
      retention: current,
    };
  }

  try {
    let tenant = policyContext(context);
    if (workspaceNetwork(context.config.bases) === "mainnet") {
      const presence = owner !== null && typeof owner === "object" ? owner : await senderPresence(tenant, owner);
      const intent = { periodDays, expectedRevision: current.version, graceDays: RETENTION_GRACE_DAYS };
      const summary = periodDays === null
        ? "Keep eligible agreements indefinitely. Saving this policy incurs a Mainnet network fee."
        : `Expire eligible agreements after ${periodDays} days, with a ${RETENTION_GRACE_DAYS}-day grace period. Saving this policy incurs a Mainnet network fee.`;
      const reviewed = await reviewWorkspaceOperation(tenant, presence, "retention:change", intent, input.mainnetReviewSha256, summary);
      if ("mainnetReview" in reviewed)
        return { message: summary, retention: current, mainnetReview: reviewed.mainnetReview };
      tenant = reviewed.context;
    }
    const result = await setNativeRetentionPolicy(
      tenant,
      owner,
      {
        confirm: true,
        expectedRevision: input.version,
        durationDays: periodDays,
        effectiveAt: context.now() + RETENTION_GRACE_DAYS * DAY_MS,
      },
    );
    if (result.state === "pending") {
      return {
        message: result.reason,
        retention: { ...current, status: "pending" },
      };
    }
    return {
      message: "Dual confirmed your retention policy.",
      retention: viewOf(result.receipt, true, "confirmed"),
    };
  } catch (error) {
    if (error instanceof TenantError) {
      throw new WorkspaceError("dual_unavailable", error.message, error.status);
    }
    if (
      error instanceof Error &&
      error.message === "Stale retention policy revision"
    ) {
      throw refusal(
        "The retention period changed in another window. Review it and choose again.",
        409,
      );
    }
    throw error;
  }
}
