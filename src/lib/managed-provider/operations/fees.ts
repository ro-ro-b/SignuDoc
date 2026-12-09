import { queryMany, type DbExecutor } from "../../db/connection.ts";
import {
  callTenantDual,
  type TenantTransport,
} from "../../dual-tenant/client.ts";
import { parseActionLogs } from "../../dual-tenant/contract.ts";
import { ACTION_ID_PATTERN } from "../../dual-tenant/protocol.ts";
import { workspaceNetwork } from "../../dual-workspace/protocol.ts";
import type { ProviderNetwork } from "./access.ts";

/**
 * Exact Dual fees for the statement, from the same public action-log readback
 * the issuance journals use (total_fee_wei on the action's own receipt). A
 * fee is kept only for a completed action whose receipt states it exactly.
 * Nothing is estimated from a fee table, and nothing converts DUAL to money.
 */
export type FeeReadback = {
  actionId: string;
  account: string;
  actionName: string;
  feeWei: string;
  readAt: number;
};

const ACCOUNT = /^0x[0-9a-f]{40}$/;

export async function readCachedFees(
  db: DbExecutor,
  network: ProviderNetwork,
  actionIds: readonly string[],
): Promise<Map<string, FeeReadback>> {
  const ids = [...new Set(actionIds)].filter((id) =>
    ACTION_ID_PATTERN.test(id),
  );
  if (!ids.length) return new Map();
  const rows = await queryMany<FeeReadback>(
    db,
    `SELECT action_id AS "actionId", account, action_name AS "actionName",
            fee_wei::text AS "feeWei", read_at::float8 AS "readAt"
     FROM public.provider_dual_fee_readbacks
     WHERE network = $1 AND action_id = ANY($2::text[])
       AND public.provider_console_network() = $1`,
    [network, ids],
  );
  return new Map(rows.map((row) => [row.actionId, row]));
}

/** One exact readback, or null while Dual cannot yet state the fee. */
export async function readActionFee(
  transport: TenantTransport,
  actionId: string,
  now: number,
): Promise<FeeReadback | null> {
  if (!ACTION_ID_PATTERN.test(actionId)) return null;
  const result = await callTenantDual(
    "publicActionLogs",
    { credential: { kind: "none" }, query: { id: actionId, limit: "1" } },
    transport,
  );
  if (result.kind !== "ok") return null;
  let entries;
  try {
    entries = parseActionLogs(result.json);
  } catch {
    return null;
  }
  const [entry] = entries;
  const accountId = entry?.account?.toLowerCase() ?? "";
  if (
    entries.length !== 1 ||
    !entry ||
    entry.id !== actionId ||
    entry.status !== "completed" ||
    entry.totalFeeWei === null ||
    !ACCOUNT.test(accountId) ||
    !entry.name
  )
    return null;
  return {
    actionId,
    account: accountId,
    actionName: entry.name,
    feeWei: entry.totalFeeWei,
    readAt: now,
  };
}

export type FeeReadbackBudget = {
  /** At most this many uncached actions are read in one call. */
  maxActions: number;
  concurrency: number;
  /** Stop starting new reads after this many milliseconds. */
  budgetMs: number;
  /** Per-request timeout; a timed-out read is simply read again later. */
  timeoutMs: number;
};

/** Kept small: a page view reads at most a few fees; kept fees are never read again. */
export const DEFAULT_FEE_BUDGET: FeeReadbackBudget = {
  maxActions: 16,
  concurrency: 4,
  budgetMs: 4_000,
  timeoutMs: 2_000,
};

const FEE_READBACK_ROTATION_MS = 10_000;

/**
 * Read uncached fees within a small budget. Only public, read-only requests
 * are made, with no workspace credential. The transport must be for the
 * grant's network; any other transport reads nothing.
 */
export async function readbackFees(
  transport: TenantTransport,
  network: ProviderNetwork,
  actionIds: readonly string[],
  now: () => number,
  budget: FeeReadbackBudget = DEFAULT_FEE_BUDGET,
): Promise<{ confirmed: FeeReadback[]; unread: string[] }> {
  const ids = [...new Set(actionIds)].filter((id) =>
    ACTION_ID_PATTERN.test(id),
  );
  if (workspaceNetwork(transport.bases) !== network)
    return { confirmed: [], unread: ids };
  const limited: TenantTransport = {
    ...transport,
    limits: {
      attempts: 1,
      backoffMs: [],
      maxResponseBytes: 256 * 1024,
      timeoutMs: budget.timeoutMs,
    },
  };
  const startedAt = now();
  // A persistently unavailable receipt must not use a budget slot on every
  // refresh while other receipts are ready. Rotate through bounded batches
  // without treating an unsuccessful read as a confirmed fee.
  const start =
    ids.length > budget.maxActions
      ? (Math.floor(startedAt / FEE_READBACK_ROTATION_MS) * budget.maxActions) %
        ids.length
      : 0;
  const queue = [...ids.slice(start), ...ids.slice(0, start)].slice(
    0,
    budget.maxActions,
  );
  const deadline = startedAt + budget.budgetMs;
  const confirmed: FeeReadback[] = [];
  async function worker() {
    for (;;) {
      if (now() >= deadline) return;
      const id = queue.shift();
      if (!id) return;
      try {
        const fee = await readActionFee(limited, id, now());
        if (fee) confirmed.push(fee);
      } catch {
        // An unreadable answer leaves the fee pending; it is read again later.
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.max(1, budget.concurrency) }, worker),
  );
  const read = new Set(confirmed.map(({ actionId }) => actionId));
  return {
    confirmed,
    unread: ids.filter((id) => !read.has(id)),
  };
}

/** Keep confirmed readbacks. A row already kept is never changed. */
export async function saveFeeReadbacks(
  db: DbExecutor,
  network: ProviderNetwork,
  readbacks: readonly FeeReadback[],
): Promise<void> {
  if (!readbacks.length) return;
  await db.query(
    `INSERT INTO public.provider_dual_fee_readbacks
       (network, action_id, account, action_name, fee_wei, read_at)
     SELECT $1, r.action_id, r.account, r.action_name, r.fee_wei::numeric, r.read_at
     FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[])
       AS r(action_id, account, action_name, fee_wei, read_at)
     WHERE public.provider_console_network() = $1
     ON CONFLICT (network, action_id) DO NOTHING`,
    [
      network,
      readbacks.map(({ actionId }) => actionId),
      readbacks.map(({ account }) => account),
      readbacks.map(({ actionName }) => actionName.slice(0, 60)),
      readbacks.map(({ feeWei }) => feeWei),
      readbacks.map(({ readAt }) => readAt),
    ],
  );
}
