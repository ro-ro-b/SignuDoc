import { queryMany, queryOne, type DbExecutor } from "../../db/connection.ts";
import type {
  ProviderClient,
  ProviderNetwork,
  ProviderOperationsAccess,
} from "./access.ts";

/**
 * The client workspaces a Provider Console read may touch, as one CTE that
 * every query joins before it reads a client row. It keeps a granted client
 * only while its workspace is active under the exact granted organization,
 * and only while this database is bound to the grant's network. Parameters:
 * $1 workspace ids, $2 organization ids (pairwise), $3 network.
 */
export const PROVIDER_SCOPE_CTE = `provider_scope AS MATERIALIZED (
  SELECT w.id AS workspace_id, w.organization_id, w.wallet_id, w.wallet_address
  FROM unnest($1::text[], $2::text[]) AS granted(workspace_id, organization_id)
  JOIN public.dual_workspaces w
    ON w.id = granted.workspace_id
   AND w.organization_id = granted.organization_id
   AND w.status = 'active'
  WHERE public.provider_console_network() = $3::text
)`;

export type ScopedClient = ProviderClient & {
  walletId: string;
  walletAddress: string | null;
};

export type ClientScope = {
  network: ProviderNetwork;
  /** Null when this database's network binding cannot be read. */
  databaseNetwork: ProviderNetwork | null;
  clients: ScopedClient[];
  unavailable: Array<{ client: ProviderClient; reason: string }>;
};

export function scopeParams(
  scope: Pick<ClientScope, "network"> & {
    clients: ReadonlyArray<
      Pick<ProviderClient, "workspaceId" | "organizationId">
    >;
  },
): [string[], string[], string] {
  return [
    scope.clients.map(({ workspaceId }) => workspaceId),
    scope.clients.map(({ organizationId }) => organizationId),
    scope.network,
  ];
}

export async function readDatabaseNetwork(
  db: DbExecutor,
): Promise<ProviderNetwork | null> {
  const row = await queryOne<{ network: string | null }>(
    db,
    "SELECT public.provider_console_network() AS network",
  );
  return row?.network === "sandbox" || row?.network === "mainnet"
    ? row.network
    : null;
}

/**
 * Re-verify the granted clients against the workspace table, in the caller's
 * read snapshot. A client that is not active under its granted organization
 * is reported without saying which part failed.
 */
export async function resolveClientScope(
  db: DbExecutor,
  access: ProviderOperationsAccess,
): Promise<ClientScope> {
  const granted = access.clients.filter(
    ({ operationsGranted, billingGranted }) =>
      operationsGranted || billingGranted,
  );
  const databaseNetwork = await readDatabaseNetwork(db);
  if (databaseNetwork !== access.network) {
    return {
      network: access.network,
      databaseNetwork,
      clients: [],
      unavailable: granted.map((client) => ({
        client,
        reason:
          databaseNetwork === null
            ? "This installation's network binding could not be read."
            : `This grant is for ${access.network === "mainnet" ? "Mainnet" : "Sandbox"}, but this installation serves ${databaseNetwork === "mainnet" ? "Mainnet" : "Sandbox"}.`,
      })),
    };
  }
  const rows = granted.length
    ? await queryMany<{
        workspaceId: string;
        walletId: string;
        walletAddress: string | null;
      }>(
        db,
        `WITH ${PROVIDER_SCOPE_CTE}
         SELECT workspace_id AS "workspaceId", wallet_id AS "walletId",
                lower(wallet_address) AS "walletAddress"
         FROM provider_scope`,
        scopeParams({ network: access.network, clients: granted }),
      )
    : [];
  const verified = new Map(rows.map((row) => [row.workspaceId, row]));
  const clients: ScopedClient[] = [];
  const unavailable: ClientScope["unavailable"] = [];
  for (const client of granted) {
    const row = verified.get(client.workspaceId);
    if (row)
      clients.push({
        ...client,
        walletId: row.walletId,
        walletAddress: row.walletAddress,
      });
    else
      unavailable.push({
        client,
        reason:
          "This client workspace is not active under its granted organization.",
      });
  }
  return { network: access.network, databaseNetwork, clients, unavailable };
}
