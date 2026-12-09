import type { PoolClient } from "pg";
import {
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "../../db/connection.ts";
import type { TenantTransport } from "../../dual-tenant/client.ts";
import {
  checkProviderAccess,
  type ProviderNetwork,
  type ProviderOperationsAccess,
} from "./access.ts";
import { readClientJobQueue } from "./agent-jobs.ts";
import { readClientAgreementQueue } from "./agreements.ts";
import { readClientBookingQueue } from "./bookings.ts";
import { readClientDocumentQueue } from "./documents.ts";
import {
  DEFAULT_FEE_BUDGET,
  readbackFees,
  readCachedFees,
  saveFeeReadbacks,
  type FeeReadbackBudget,
} from "./fees.ts";
import { mergeSections, type QueueSection } from "./queue.ts";
import { readProviderRates, type ProviderRate } from "./rates.ts";
import {
  PROVIDER_SCOPE_CTE,
  resolveClientScope,
  scopeParams,
  type ClientScope,
  type ScopedClient,
} from "./scope.ts";
import {
  readClientServiceStatus,
  type ServiceSignal,
} from "./service-status.ts";
import {
  buildStatement,
  statementPeriods,
  type Statement,
} from "./statement.ts";
import {
  readClientUsage,
  type StatementPeriod,
  type UsageItem,
} from "./usage.ts";

export type ProviderOperationsData =
  | { state: "unavailable"; problem: string }
  | {
      state: "ready";
      network: ProviderNetwork;
      generatedAt: number;
      scope: ClientScope;
      queue: QueueSection;
      service: Array<{
        clientWorkspaceId: string;
        signals: ServiceSignal[] | null;
      }>;
      billing:
        | { state: "unavailable"; problem: string }
        | {
            state: "ready";
            rates: ProviderRate[];
            current: Statement;
            previous: Statement;
            feeReadback: {
              cached: number;
              readNow: number;
              stillPending: number;
              /** False when this installation cannot read Dual for this network. */
              available: boolean;
            };
          };
    };

export type ProviderOperationsDeps = {
  database: DbPool;
  /** The server-only reader for this authenticated actor’s current grants. */
  readCurrentAccess: (database: DbExecutor) => Promise<ProviderOperationsAccess>;
  /** The server clock in milliseconds; tests pass a fixed one. */
  now?: () => number;
  /** The installation's Dual transport, for public fee readback only. */
  transport: TenantTransport | null;
  feeBudget?: FeeReadbackBudget;
};

class ProviderGrantsChanged extends Error {}

type ReadSnapshot = <T>(read: (db: PoolClient) => Promise<T>) => Promise<T>;

function accessSnapshot(access: ProviderOperationsAccess): string {
  return JSON.stringify({
    ...access,
    clients: [...access.clients].sort((a, b) =>
      a.workspaceId.localeCompare(b.workspaceId),
    ),
  });
}

/** A read-only, repeatable-read snapshot: every read in it sees one state. */
export function withReadSnapshot<T>(
  database: DbPool,
  run: (db: PoolClient) => Promise<T>,
): Promise<T> {
  return withTransaction(async (client) => {
    await client.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
    );
    return run(client);
  }, database);
}

async function stillInScope(
  db: PoolClient,
  network: ProviderNetwork,
  client: ScopedClient,
): Promise<boolean> {
  const { rows } = await db.query<{ scoped: number }>(
    `WITH ${PROVIDER_SCOPE_CTE} SELECT count(*)::int AS scoped FROM provider_scope`,
    scopeParams({ network, clients: [client] }),
  );
  return rows[0]?.scoped === 1;
}

async function clientQueue(
  readSnapshot: ReadSnapshot,
  network: ProviderNetwork,
  client: ScopedClient,
  now: number,
): Promise<QueueSection> {
  const sections: QueueSection[] = [];
  const parts: Array<[string, (db: PoolClient) => Promise<QueueSection>]> = [
    ["Agreements", (db) => readClientAgreementQueue(db, network, client, now)],
    ["Issued documents", (db) => readClientDocumentQueue(db, network, client)],
    ["Private jobs", (db) => readClientJobQueue(db, network, client)],
    [
      "Bookings",
      async (db) => {
        // The job board reads by workspace; check the grant in this snapshot first.
        if (!(await stillInScope(db, network, client)))
          throw new Error("The client left the provider scope.");
        return readClientBookingQueue(db, client, now);
      },
    ],
  ];
  for (const [name, read] of parts) {
    try {
      sections.push(await readSnapshot(read));
    } catch (error) {
      if (error instanceof ProviderGrantsChanged) throw error;
      console.error(`[provider-operations] ${name}`, error);
      sections.push({
        items: [],
        summaries: new Map(),
        unavailable: [
          {
            clientWorkspaceId: client.workspaceId,
            reason: `${name} could not be read just now.`,
          },
        ],
      });
    }
  }
  const queue = mergeSections(sections);
  queue.items = queue.items.map((item, index) => ({
    ...item,
    key: `operations:${client.workspaceId}:${index}`,
    handle: "",
    evidence: [],
    handoff: null,
  }));
  return queue;
}

async function readBilling(
  deps: ProviderOperationsDeps & { now: () => number },
  access: ProviderOperationsAccess,
  clients: ScopedClient[],
  now: number,
  readSnapshot: ReadSnapshot,
  requireCurrentAccess: (database: DbExecutor) => Promise<void>,
) {
  const { network } = access;
  const periods = statementPeriods(now);
  const usage = { current: [] as UsageItem[], previous: [] as UsageItem[] };
  for (const client of clients) {
    await readSnapshot(async (db) => {
      const current = await readClientUsage(db, network, client, periods.current, false);
      const previous = await readClientUsage(db, network, client, periods.previous, false);
      usage.current.push(...current.items);
      usage.previous.push(...previous.items);
    });
  }
  const actionIds = [...usage.current, ...usage.previous].flatMap(
    ({ actions }) => actions.map(({ actionId }) => actionId),
  );
  const { rates, fees } = await readSnapshot(async (db) => ({
    rates: await readProviderRates(
      db,
      access.providerWorkspaceId,
      network,
      clients.map(({ workspaceId }) => workspaceId),
    ),
    fees: await readCachedFees(db, network, actionIds),
  }));
  const cached = fees.size;
  const uncached = [...new Set(actionIds)].filter((id) => !fees.has(id));
  let readNow = 0;
  if (deps.transport && uncached.length) {
    await requireCurrentAccess(deps.database);
    const result = await readbackFees(
      deps.transport,
      network,
      uncached,
      deps.now,
      deps.feeBudget ?? DEFAULT_FEE_BUDGET,
    );
    await requireCurrentAccess(deps.database);
    await saveFeeReadbacks(deps.database, network, result.confirmed);
    for (const fee of result.confirmed) fees.set(fee.actionId, fee);
    readNow = result.confirmed.length;
  }
  const statementClients = clients.map(({ workspaceId, name }) => ({
    workspaceId,
    name,
  }));
  const build = (period: StatementPeriod, items: UsageItem[]) =>
    buildStatement({
      period,
      network,
      clients: statementClients,
      usage: items,
      pending: [],
      rates,
      fees,
    });
  return {
    state: "ready" as const,
    rates,
    current: build(periods.current, usage.current),
    previous: build(periods.previous, usage.previous),
    feeReadback: {
      cached,
      readNow,
      stillPending: uncached.length - readNow,
      available: deps.transport !== null,
    },
  };
}

/**
 * Everything the Provider Console operations view shows, for an access object
 * the server route built from a fresh identity and current grants.
 */
export async function loadProviderOperations(
  accessInput: unknown,
  options: ProviderOperationsDeps,
): Promise<ProviderOperationsData> {
  const deps = { ...options, now: options.now ?? (() => Date.now()) };
  const checked = checkProviderAccess(accessInput);
  if (!checked.ok) return { state: "unavailable", problem: checked.problem };
  const { access } = checked;
  const now = deps.now();
  const initial = accessSnapshot(access);
  async function requireCurrentAccess(database: DbExecutor) {
    const current = checkProviderAccess(await deps.readCurrentAccess(database));
    if (!current.ok || accessSnapshot(current.access) !== initial)
      throw new ProviderGrantsChanged();
  }
  const readSnapshot: ReadSnapshot = (read) =>
    withReadSnapshot(deps.database, async (db) => {
      await requireCurrentAccess(db);
      return read(db);
    });

  try {
    const scope = await readSnapshot((db) =>
      resolveClientScope(db, {
        ...access,
        clients: access.clients.filter(({ acceptedAt }) => acceptedAt <= now),
      }),
    );
    const sections: QueueSection[] = [];
    const service: Array<{
      clientWorkspaceId: string;
      signals: ServiceSignal[] | null;
    }> = [];
    for (const client of scope.clients.filter(
      ({ operationsGranted }) => operationsGranted,
    )) {
      sections.push(await clientQueue(readSnapshot, access.network, client, now));
      let signals: ServiceSignal[] | null = null;
      try {
        signals = await readSnapshot((db) =>
          readClientServiceStatus(db, access.network, client, now),
        );
      } catch (error) {
        if (error instanceof ProviderGrantsChanged) throw error;
        console.error("[provider-operations] service status", error);
      }
      service.push({ clientWorkspaceId: client.workspaceId, signals });
    }
    let billing: Extract<ProviderOperationsData, { state: "ready" }>["billing"];
    try {
      billing = await readBilling(
        deps,
        access,
        scope.clients.filter(({ billingGranted }) => billingGranted),
        now,
        readSnapshot,
        requireCurrentAccess,
      );
    } catch (error) {
      if (error instanceof ProviderGrantsChanged) throw error;
      console.error("[provider-operations] billing", error);
      billing = {
        state: "unavailable",
        problem: "Usage and billing could not be read just now. Nothing was charged.",
      };
    }
    // Discard any collected data if the client changed access during this load.
    await requireCurrentAccess(deps.database);
    return {
      state: "ready",
      network: access.network,
      generatedAt: now,
      scope,
      queue: mergeSections(sections),
      service,
      billing,
    };
  } catch (error) {
    if (!(error instanceof ProviderGrantsChanged)) throw error;
    return {
      state: "unavailable",
      problem: "A client grant changed while Operations was loading. Reload to see current access.",
    };
  }
}
