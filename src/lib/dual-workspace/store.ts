import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";

// The database side of workspaces (db/migrations/*_dual_workspaces.sql).
// Every write that guards against a race says what it expects in its WHERE
// clause and reports whether it won, so two requests can never both pass.

export type SessionStage = "active" | "create" | "sign_in" | "verify";

/**
 * Who a signed-in session is in its workspace: its own account (owner), or
 * a teammate who joined by invitation (member). Shared by every check.
 */
export type WorkspaceRole = "member" | "owner";

export type SessionRow = {
  accessExpiresAt: number | null;
  accessOrgId: string | null;
  createdAt: number;
  expiresAt: number;
  id: string;
  keyId: string;
  lastSeenAt: number;
  refreshLeaseId: string | null;
  refreshLeaseUntil: number | null;
  role: WorkspaceRole;
  sealed: Buffer;
  stage: SessionStage;
  version: number;
  walletId: string | null;
  workspaceId: string | null;
};

type SessionDbRow = {
  access_expires_at: number | string | null;
  access_org_id: string | null;
  created_at: number | string;
  expires_at: number | string;
  id: string;
  key_id: string;
  last_seen_at: number | string;
  refresh_lease_id: string | null;
  refresh_lease_until: number | string | null;
  role: WorkspaceRole;
  sealed: Buffer;
  stage: SessionStage;
  version: number;
  wallet_id: string | null;
  workspace_id: string | null;
};

const SESSION_COLUMNS = `id, stage, role, wallet_id, workspace_id, sealed, key_id,
  access_org_id, access_expires_at, refresh_lease_id, refresh_lease_until,
  version, created_at, last_seen_at, expires_at`;

const toNumber = (value: number | string): number => Number(value);
const toNumberOrNull = (value: number | string | null): number | null =>
  value === null ? null : Number(value);

function mapSession(row: SessionDbRow): SessionRow {
  return {
    accessExpiresAt: toNumberOrNull(row.access_expires_at),
    accessOrgId: row.access_org_id,
    createdAt: toNumber(row.created_at),
    expiresAt: toNumber(row.expires_at),
    id: row.id,
    keyId: row.stage === "active" && row.role === "member"
      ? row.key_id.replace(/^enterprise-v1:/, "")
      : row.key_id,
    lastSeenAt: toNumber(row.last_seen_at),
    refreshLeaseId: row.refresh_lease_id,
    refreshLeaseUntil: toNumberOrNull(row.refresh_lease_until),
    role: row.role === "member" ? "member" : "owner",
    sealed: row.sealed,
    stage: row.stage,
    version: row.version,
    walletId: row.wallet_id,
    workspaceId: row.workspace_id,
  };
}

export type NewSession = {
  accessExpiresAt: number | null;
  accessOrgId: string | null;
  expiresAt: number;
  id: string;
  keyId: string;
  now: number;
  role: WorkspaceRole;
  sealed: Buffer;
  stage: SessionStage;
  walletId: string | null;
  workspaceId: string | null;
};

export async function insertSession(
  database: DbExecutor,
  session: NewSession,
): Promise<void> {
  await database.query(
    `
      insert into public.dual_workspace_sessions (
        id, stage, wallet_id, workspace_id, sealed, key_id, access_org_id,
        access_expires_at, version, created_at, last_seen_at, expires_at, role
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9, $9, $10, $11)
    `,
    [
      session.id,
      session.stage,
      session.walletId,
      session.workspaceId,
      session.sealed,
      session.keyId,
      session.accessOrgId,
      session.accessExpiresAt,
      session.now,
      session.expiresAt,
      session.role,
    ],
  );
}

export async function readSession(
  database: DbExecutor,
  id: string,
): Promise<SessionRow | null> {
  const row = await queryOne<SessionDbRow>(
    database,
    `select ${SESSION_COLUMNS} from public.dual_workspace_sessions where id = $1`,
    [id],
  );

  return row ? mapSession(row) : null;
}

export type SessionChanges = {
  accessExpiresAt?: number | null;
  accessOrgId?: string | null;
  expiresAt?: number;
  keyId: string;
  role?: WorkspaceRole;
  sealed: Buffer;
  stage?: SessionStage;
  walletId?: string | null;
  workspaceId?: string | null;
};

/**
 * Writes a session if nobody else has since. Returns the new version, or
 * null when the row changed (or went) in the meantime.
 */
export async function writeSession(
  database: DbExecutor,
  id: string,
  expectedVersion: number,
  changes: SessionChanges,
): Promise<number | null> {
  const row = await queryOne<{ version: number }>(
    database,
    `
      update public.dual_workspace_sessions set
        sealed = $3,
        key_id = $4,
        stage = coalesce($5, stage),
        wallet_id = case when $6::boolean then $7 else wallet_id end,
        workspace_id = case when $8::boolean then $9 else workspace_id end,
        access_org_id = case when $10::boolean then $11 else access_org_id end,
        access_expires_at = case when $12::boolean then $13::bigint else access_expires_at end,
        expires_at = coalesce($14::bigint, expires_at),
        role = coalesce($15, role),
        version = version + 1
      where id = $1 and version = $2
      returning version
    `,
    [
      id,
      expectedVersion,
      changes.sealed,
      changes.keyId,
      changes.stage ?? null,
      changes.walletId !== undefined,
      changes.walletId ?? null,
      changes.workspaceId !== undefined,
      changes.workspaceId ?? null,
      changes.accessOrgId !== undefined,
      changes.accessOrgId ?? null,
      changes.accessExpiresAt !== undefined,
      changes.accessExpiresAt ?? null,
      changes.expiresAt ?? null,
      changes.role ?? null,
    ],
  );

  return row ? row.version : null;
}

/**
 * Takes the session's refresh lease, so that only one request at a time
 * spends its one-time refresh token. Returns the row as it stood when the
 * lease was taken, or null when someone else holds it (or the session
 * changed or went).
 */
export async function takeRefreshLease(
  database: DbExecutor,
  input: {
    expectedVersion: number;
    id: string;
    leaseId: string;
    now: number;
    until: number;
  },
): Promise<SessionRow | null> {
  const row = await queryOne<SessionDbRow>(
    database,
    `
      update public.dual_workspace_sessions set
        refresh_lease_id = $2,
        refresh_lease_until = $3
      where id = $1
        and version = $4
        and (refresh_lease_until is null or refresh_lease_until <= $5)
      returning ${SESSION_COLUMNS}
    `,
    [input.id, input.leaseId, input.until, input.expectedVersion, input.now],
  );

  return row ? mapSession(row) : null;
}

/** Stores refreshed tokens and gives the lease back. False if the lease was lost. */
export async function finishRefresh(
  database: DbExecutor,
  input: {
    accessExpiresAt: number;
    id: string;
    keyId: string;
    leaseId: string;
    sealed: Buffer;
  },
): Promise<number | null> {
  const row = await queryOne<{ version: number }>(
    database,
    `
      update public.dual_workspace_sessions set
        sealed = $3,
        key_id = $4,
        access_expires_at = $5,
        refresh_lease_id = null,
        refresh_lease_until = null,
        version = version + 1
      where id = $1 and refresh_lease_id = $2
      returning version
    `,
    [input.id, input.leaseId, input.sealed, input.keyId, input.accessExpiresAt],
  );

  return row ? row.version : null;
}

export async function dropRefreshLease(
  database: DbExecutor,
  id: string,
  leaseId: string,
): Promise<void> {
  await database.query(
    `
      update public.dual_workspace_sessions set
        refresh_lease_id = null,
        refresh_lease_until = null
      where id = $1 and refresh_lease_id = $2
    `,
    [id, leaseId],
  );
}

/** Notes that the session was used, at most once a minute. */
export async function touchSession(
  database: DbExecutor,
  id: string,
  now: number,
  everyMs: number,
): Promise<void> {
  await database.query(
    `
      update public.dual_workspace_sessions set last_seen_at = $2
      where id = $1 and last_seen_at <= $3
    `,
    [id, now, now - everyMs],
  );
}

export async function deleteSession(
  database: DbExecutor,
  id: string,
): Promise<void> {
  await database.query(
    "delete from public.dual_workspace_sessions where id = $1",
    [id],
  );
}

export async function deleteExpiredSessions(
  database: DbExecutor,
  now: number,
  idleMs: number,
): Promise<number> {
  const result = await database.query(
    `
      delete from public.dual_workspace_sessions
      where expires_at <= $1
         or (stage = 'active' and last_seen_at <= $2)
    `,
    [now, now - idleMs],
  );

  return result.rowCount ?? 0;
}

export type WorkspaceStatus =
  "active" | "conflict" | "dispatched" | "failed" | "intent";

export type WorkspaceRow = {
  enterprisePolicy?: unknown;
  activatedAt: number | null;
  createdAt: number;
  dispatchedAt: number | null;
  fqdn: string;
  id: string;
  lastProblem: string | null;
  organizationId: string | null;
  organizationName: string;
  status: WorkspaceStatus;
  updatedAt: number;
  walletAddress: string | null;
  walletId: string;
};

type WorkspaceDbRow = {
  enterprise_policy?: unknown;
  activated_at: number | string | null;
  created_at: number | string;
  dispatched_at: number | string | null;
  fqdn: string;
  id: string;
  last_problem: string | null;
  organization_id: string | null;
  organization_name: string;
  status: WorkspaceStatus;
  updated_at: number | string;
  wallet_address: string | null;
  wallet_id: string;
};

const WORKSPACE_COLUMNS = `to_jsonb(dual_workspaces) -> 'enterprise_policy' AS enterprise_policy, id, wallet_id, wallet_address, organization_id,
  organization_name, fqdn, status, last_problem, dispatched_at, activated_at,
  created_at, updated_at`;

function mapWorkspace(row: WorkspaceDbRow): WorkspaceRow {
  return {
    ...(row.enterprise_policy != null ? { enterprisePolicy: row.enterprise_policy } : {}),
    activatedAt: toNumberOrNull(row.activated_at),
    createdAt: toNumber(row.created_at),
    dispatchedAt: toNumberOrNull(row.dispatched_at),
    fqdn: row.fqdn,
    id: row.id,
    lastProblem: row.last_problem,
    organizationId: row.organization_id,
    organizationName: row.organization_name,
    status: row.status,
    updatedAt: toNumber(row.updated_at),
    walletAddress: row.wallet_address,
    walletId: row.wallet_id,
  };
}

export async function readWorkspace(
  database: DbExecutor,
  id: string,
): Promise<WorkspaceRow | null> {
  const row = await queryOne<WorkspaceDbRow>(
    database,
    `select ${WORKSPACE_COLUMNS} from public.dual_workspaces where id = $1`,
    [id],
  );

  return row ? mapWorkspace(row) : null;
}

export async function readWorkspaceByWallet(
  database: DbExecutor,
  walletId: string,
): Promise<WorkspaceRow | null> {
  const row = await queryOne<WorkspaceDbRow>(
    database,
    `select ${WORKSPACE_COLUMNS} from public.dual_workspaces where wallet_id = $1`,
    [walletId],
  );

  return row ? mapWorkspace(row) : null;
}

/** The active workspaces made here for these organizations, and no others. */
export async function readActiveWorkspacesByOrganization(
  database: DbExecutor,
  organizationIds: readonly string[],
): Promise<WorkspaceRow[]> {
  if (organizationIds.length === 0) {
    return [];
  }

  const rows = await queryMany<WorkspaceDbRow>(
    database,
    `select ${WORKSPACE_COLUMNS} from public.dual_workspaces
     where status = 'active' and organization_id = any($1::text[])`,
    [[...organizationIds]],
  );

  return rows.map(mapWorkspace);
}

export type InviteState =
  | "dispatched"
  | "not_applied"
  | "refused"
  | "sent"
  | "uncertain";

export type InviteRow = {
  dispatchedAt: number;
  email: string;
  id: string;
  memberId: string | null;
  state: InviteState;
};

type InviteDbRow = {
  dispatched_at: number | string;
  email: string;
  id: string;
  member_id: string | null;
  state: InviteState;
};

const INVITE_COLUMNS = "id, email, state, member_id, dispatched_at";

function mapInvite(row: InviteDbRow): InviteRow {
  return {
    dispatchedAt: toNumber(row.dispatched_at),
    email: row.email,
    id: row.id,
    memberId: row.member_id,
    state: row.state,
  };
}

/**
 * Records an invitation as dispatched, just before its one POST. Null when
 * another for this address is still open: one at a time, whatever the
 * number of tabs or clicks.
 */
export async function openInvite(
  database: DbExecutor,
  input: {
    email: string;
    id: string;
    now: number;
    organizationId: string;
    workspaceId: string;
  },
): Promise<InviteRow | null> {
  try {
    const row = await queryOne<InviteDbRow>(
      database,
      `
        insert into public.dual_workspace_invites (
          id, workspace_id, organization_id, email, state, dispatched_at,
          updated_at
        ) values ($1, $2, $3, $4, 'dispatched', $5, $5)
        returning ${INVITE_COLUMNS}
      `,
      [input.id, input.workspaceId, input.organizationId, input.email, input.now],
    );

    return row ? mapInvite(row) : null;
  } catch (error) {
    if (isUniqueViolation(error)) {
      return null;
    }

    throw error;
  }
}

/** Moves an invitation on, only from the states given. */
export async function settleInvite(
  database: DbExecutor,
  id: string,
  from: readonly InviteState[],
  changes: {
    httpStatus?: number | null;
    memberId?: string | null;
    now: number;
    state: InviteState;
  },
): Promise<boolean> {
  const result = await database.query(
    `
      update public.dual_workspace_invites set
        state = $3,
        member_id = coalesce($4, member_id),
        http_status = coalesce($5::integer, http_status),
        resolved_at = case when $3 in ('dispatched', 'uncertain') then null else $6::bigint end,
        updated_at = $6
      where id = $1 and state = any($2::text[])
    `,
    [
      id,
      from,
      changes.state,
      changes.memberId ?? null,
      changes.httpStatus ?? null,
      changes.now,
    ],
  );

  return (result.rowCount ?? 0) === 1;
}

/** The workspace's invitations from here, newest first. */
export async function listInvites(
  database: DbExecutor,
  workspaceId: string,
  limit: number,
): Promise<InviteRow[]> {
  const rows = await queryMany<InviteDbRow>(
    database,
    `select ${INVITE_COLUMNS} from public.dual_workspace_invites
     where workspace_id = $1
     order by dispatched_at desc, id desc
     limit $2`,
    [workspaceId, limit],
  );

  return rows.map(mapInvite);
}

/** The newest invitation from here to this address that is open or was sent. */
export async function readLatestInvite(
  database: DbExecutor,
  workspaceId: string,
  email: string,
): Promise<InviteRow | null> {
  const row = await queryOne<InviteDbRow>(
    database,
    `select ${INVITE_COLUMNS} from public.dual_workspace_invites
     where workspace_id = $1 and email = $2
       and state in ('dispatched', 'uncertain', 'sent')
     order by dispatched_at desc limit 1`,
    [workspaceId, email],
  );

  return row ? mapInvite(row) : null;
}

export type JoinState =
  | "accepted"
  | "dispatched"
  | "not_applied"
  | "refused"
  | "uncertain";

/**
 * Takes the one use this app makes of an invitation link, before its GET.
 * False when the link was already sent from here (or is being sent now);
 * only one Dual definitely did not process may be sent again.
 */
export async function claimJoin(
  database: DbExecutor,
  input: { linkKey: string; now: number; workspaceId: string },
): Promise<boolean> {
  const row = await queryOne<{ link_key: string }>(
    database,
    `
      insert into public.dual_workspace_joins (
        link_key, workspace_id, state, dispatched_at
      ) values ($1, $2, 'dispatched', $3)
      on conflict (link_key) do update set
        state = 'dispatched',
        http_status = null,
        dispatched_at = excluded.dispatched_at,
        resolved_at = null
      where public.dual_workspace_joins.state = 'not_applied'
        and public.dual_workspace_joins.workspace_id = excluded.workspace_id
      returning link_key
    `,
    [input.linkKey, input.workspaceId, input.now],
  );

  return row !== null;
}

export async function settleJoin(
  database: DbExecutor,
  linkKey: string,
  changes: { httpStatus: number | null; now: number; state: JoinState },
): Promise<void> {
  await database.query(
    `
      update public.dual_workspace_joins set
        state = $2,
        http_status = $3,
        resolved_at = $4
      where link_key = $1 and state = 'dispatched'
    `,
    [linkKey, changes.state, changes.httpStatus, changes.now],
  );
}

/**
 * Records that this account is about to create an organization, and with
 * which name and domain. An existing row that is not yet in use takes the
 * new name. Its domain never changes once a creation was sent with it:
 * that domain is what proves, later, that an organization came from here.
 * Returns the row as it now stands; the caller checks its status.
 */
export async function recordIntent(
  database: DbExecutor,
  input: {
    fqdn: string;
    id: string;
    now: number;
    organizationName: string;
    walletAddress: string | null;
    walletId: string;
  },
): Promise<WorkspaceRow> {
  await database.query(
    `
      insert into public.dual_workspaces (
        id, wallet_id, wallet_address, organization_name, fqdn, status,
        created_at, updated_at
      ) values ($1, $2, $3, $4, $5, 'intent', $6, $6)
      on conflict (wallet_id) do update set
        organization_name = excluded.organization_name,
        fqdn = case
          when public.dual_workspaces.dispatched_at is null then excluded.fqdn
          else public.dual_workspaces.fqdn
        end,
        wallet_address = coalesce(
          public.dual_workspaces.wallet_address,
          excluded.wallet_address
        ),
        status = 'intent',
        last_problem = null,
        updated_at = excluded.updated_at
      where public.dual_workspaces.status in ('intent', 'failed')
        and public.dual_workspaces.organization_id is null
    `,
    [
      input.id,
      input.walletId,
      input.walletAddress,
      input.organizationName,
      input.fqdn,
      input.now,
    ],
  );

  const row = await readWorkspaceByWallet(database, input.walletId);

  if (!row) {
    throw new Error("The workspace intent was not recorded.");
  }

  return row;
}

/** The point of no return before the one creation request. True if this caller won it. */
export async function markDispatched(
  database: DbExecutor,
  id: string,
  now: number,
): Promise<boolean> {
  const result = await database.query(
    `
      update public.dual_workspaces set
        status = 'dispatched',
        dispatched_at = $2,
        last_problem = null,
        updated_at = $2
      where id = $1 and status = 'intent' and organization_id is null
    `,
    [id, now],
  );

  return (result.rowCount ?? 0) === 1;
}

export async function setWorkspaceStatus(
  database: DbExecutor,
  id: string,
  input: {
    from: readonly WorkspaceStatus[];
    now: number;
    problem: string | null;
    to: WorkspaceStatus;
  },
): Promise<boolean> {
  const result = await database.query(
    `
      update public.dual_workspaces set
        status = $2,
        last_problem = $3,
        updated_at = $4
      where id = $1 and status = any($5::text[]) and status <> 'active'
    `,
    [id, input.to, input.problem, input.now, input.from],
  );

  return (result.rowCount ?? 0) === 1;
}

/**
 * Binds the organization once it has been read back and switched into. A
 * workspace that is already active stays bound to the same organization:
 * this never moves a workspace to another one.
 */
export async function markActive(
  database: DbExecutor,
  id: string,
  input: {
    now: number;
    organizationId: string;
    organizationName: string;
    walletAddress: string;
  },
): Promise<WorkspaceRow | null> {
  const row = await queryOne<WorkspaceDbRow>(
    database,
    `
      update public.dual_workspaces set
        status = 'active',
        organization_id = $2,
        organization_name = $3,
        wallet_address = $4,
        last_problem = null,
        activated_at = coalesce(activated_at, $5),
        updated_at = $5
      where id = $1
        and (organization_id is null or organization_id = $2)
        and status in ('dispatched', 'intent', 'active')
      returning ${WORKSPACE_COLUMNS}
    `,
    [
      id,
      input.organizationId,
      input.organizationName,
      input.walletAddress,
      input.now,
    ],
  );

  return row ? mapWorkspace(row) : null;
}

/** Called only after an explicit connection and fresh scoped organization, wallet and owner-role proof. */
export async function bindProvedOrganization(database: DbExecutor, input: {
  id: string; walletId: string; walletAddress: string; organizationId: string; organizationName: string; fqdn: string; now: number;
}): Promise<WorkspaceRow | null> {
  try {
    const row = await queryOne<WorkspaceDbRow>(database, `
      insert into public.dual_workspaces (
        id, wallet_id, wallet_address, organization_id, organization_name, fqdn, status, activated_at, created_at, updated_at
      ) values ($1,$2,$3,$4,$5,$6,'active',$7,$7,$7)
      on conflict (wallet_id) do update set
        organization_id = excluded.organization_id, organization_name = excluded.organization_name,
        wallet_address = excluded.wallet_address, fqdn = excluded.fqdn, status = 'active',
        activated_at = coalesce(dual_workspaces.activated_at, excluded.activated_at),
        last_problem = null, updated_at = excluded.updated_at
      where (dual_workspaces.organization_id = excluded.organization_id and dual_workspaces.status = 'active')
        or (dual_workspaces.organization_id is null and dual_workspaces.status in ('intent','conflict','failed'))
      returning ${WORKSPACE_COLUMNS}`,
      [input.id, input.walletId, input.walletAddress, input.organizationId, input.organizationName, input.fqdn, input.now]);
    return row ? mapWorkspace(row) : null;
  } catch (error) {
    // An existing binding for another wallet or FQDN wins.
    if (isUniqueViolation(error)) return null;
    throw error;
  }
}

export type ClaimState =
  | "confirmed"
  | "cooldown"
  | "credited"
  | "dispatched"
  | "not_applied"
  | "rejected"
  | "uncertain";

export type ClaimRow = {
  amount: string | null;
  balanceAfter: string | null;
  balanceBefore: string | null;
  balanceReadback: string | null;
  confirmedAt: number | null;
  detail: string | null;
  dispatchedAt: number;
  errorCode: number | null;
  httpStatus: number | null;
  id: string;
  nextClaimAt: number | null;
  organizationId: string;
  resolvedAt: number | null;
  state: ClaimState;
  workspaceId: string;
};

type ClaimDbRow = {
  amount: string | null;
  balance_after: string | null;
  balance_before: string | null;
  balance_readback: string | null;
  confirmed_at: number | string | null;
  detail: string | null;
  dispatched_at: number | string;
  error_code: number | null;
  http_status: number | null;
  id: string;
  next_claim_at: number | string | null;
  organization_id: string;
  resolved_at: number | string | null;
  state: ClaimState;
  workspace_id: string;
};

const CLAIM_COLUMNS = `id, workspace_id, organization_id, state, amount,
  balance_before, balance_after, balance_readback, next_claim_at, http_status,
  error_code, detail, dispatched_at, resolved_at, confirmed_at`;

function mapClaim(row: ClaimDbRow): ClaimRow {
  return {
    amount: row.amount,
    balanceAfter: row.balance_after,
    balanceBefore: row.balance_before,
    balanceReadback: row.balance_readback,
    confirmedAt: toNumberOrNull(row.confirmed_at),
    detail: row.detail,
    dispatchedAt: toNumber(row.dispatched_at),
    errorCode: row.error_code,
    httpStatus: row.http_status,
    id: row.id,
    nextClaimAt: toNumberOrNull(row.next_claim_at),
    organizationId: row.organization_id,
    resolvedAt: toNumberOrNull(row.resolved_at),
    state: row.state,
    workspaceId: row.workspace_id,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

/**
 * Records a claim as dispatched, just before its one POST. Null when another
 * claim for this workspace is still open: only one at a time, whatever the
 * number of tabs or requests.
 */
export async function openClaim(
  database: DbExecutor,
  input: {
    amount: string;
    balanceBefore: string | null;
    id: string;
    now: number;
    organizationId: string;
    workspaceId: string;
  },
): Promise<ClaimRow | null> {
  try {
    const row = await queryOne<ClaimDbRow>(
      database,
      `
        insert into public.dual_workspace_faucet_claims (
          id, workspace_id, organization_id, network, state, amount,
          balance_before, dispatched_at, created_at, updated_at
        ) values ($1, $2, $3, 'sandbox', 'dispatched', $4, $5, $6, $6, $6)
        returning ${CLAIM_COLUMNS}
      `,
      [
        input.id,
        input.workspaceId,
        input.organizationId,
        input.amount,
        input.balanceBefore,
        input.now,
      ],
    );

    return row ? mapClaim(row) : null;
  } catch (error) {
    if (isUniqueViolation(error)) {
      return null;
    }

    throw error;
  }
}

export type ClaimChanges = {
  amount?: string | null;
  balanceAfter?: string | null;
  balanceReadback?: string | null;
  confirmedAt?: number | null;
  detail?: string | null;
  errorCode?: number | null;
  httpStatus?: number | null;
  nextClaimAt?: number | null;
  resolvedAt?: number | null;
  state: ClaimState;
};

/** Moves a claim on, only from the states given. Null if it was not in one of them. */
export async function updateClaim(
  database: DbExecutor,
  id: string,
  from: readonly ClaimState[],
  changes: ClaimChanges,
  now: number,
): Promise<ClaimRow | null> {
  const has = (key: keyof ClaimChanges) => changes[key] !== undefined;
  const row = await queryOne<ClaimDbRow>(
    database,
    `
      update public.dual_workspace_faucet_claims set
        state = $3,
        amount = case when $4::boolean then $5 else amount end,
        balance_after = case when $6::boolean then $7 else balance_after end,
        balance_readback = case when $8::boolean then $9 else balance_readback end,
        next_claim_at = case when $10::boolean then $11::bigint else next_claim_at end,
        http_status = case when $12::boolean then $13::integer else http_status end,
        error_code = case when $14::boolean then $15::integer else error_code end,
        detail = case when $16::boolean then $17 else detail end,
        resolved_at = case when $18::boolean then $19::bigint else resolved_at end,
        confirmed_at = case when $20::boolean then $21::bigint else confirmed_at end,
        updated_at = $22
      where id = $1 and state = any($2::text[])
      returning ${CLAIM_COLUMNS}
    `,
    [
      id,
      from,
      changes.state,
      has("amount"),
      changes.amount ?? null,
      has("balanceAfter"),
      changes.balanceAfter ?? null,
      has("balanceReadback"),
      changes.balanceReadback ?? null,
      has("nextClaimAt"),
      changes.nextClaimAt ?? null,
      has("httpStatus"),
      changes.httpStatus ?? null,
      has("errorCode"),
      changes.errorCode ?? null,
      has("detail"),
      changes.detail ?? null,
      has("resolvedAt"),
      changes.resolvedAt ?? null,
      has("confirmedAt"),
      changes.confirmedAt ?? null,
      now,
    ],
  );

  return row ? mapClaim(row) : null;
}

export async function readClaim(
  database: DbExecutor,
  workspaceId: string,
  id: string,
): Promise<ClaimRow | null> {
  const row = await queryOne<ClaimDbRow>(
    database,
    `select ${CLAIM_COLUMNS} from public.dual_workspace_faucet_claims
     where id = $1 and workspace_id = $2`,
    [id, workspaceId],
  );

  return row ? mapClaim(row) : null;
}

export async function listClaims(
  database: DbExecutor,
  workspaceId: string,
  limit: number,
): Promise<ClaimRow[]> {
  const rows = await queryMany<ClaimDbRow>(
    database,
    `select ${CLAIM_COLUMNS} from public.dual_workspace_faucet_claims
     where workspace_id = $1
     order by dispatched_at desc, id desc
     limit $2`,
    [workspaceId, limit],
  );

  return rows.map(mapClaim);
}

export async function readOpenClaim(
  database: DbExecutor,
  workspaceId: string,
): Promise<ClaimRow | null> {
  const row = await queryOne<ClaimDbRow>(
    database,
    `select ${CLAIM_COLUMNS} from public.dual_workspace_faucet_claims
     where workspace_id = $1 and state in ('dispatched', 'uncertain')
     order by dispatched_at desc limit 1`,
    [workspaceId],
  );

  return row ? mapClaim(row) : null;
}

/** The most recent claim Dual is known to have credited. */
export async function readLastCredit(
  database: DbExecutor,
  workspaceId: string,
): Promise<ClaimRow | null> {
  const row = await queryOne<ClaimDbRow>(
    database,
    `select ${CLAIM_COLUMNS} from public.dual_workspace_faucet_claims
     where workspace_id = $1 and state in ('credited', 'confirmed')
     order by dispatched_at desc limit 1`,
    [workspaceId],
  );

  return row ? mapClaim(row) : null;
}
