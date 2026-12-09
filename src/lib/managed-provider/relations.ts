import { randomUUID } from "node:crypto";

import {
  queryMany,
  queryOne,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "../db/connection.ts";
import {
  requireActiveWorkspace,
  requireWorkspaceViewer,
  type BoundWorkspace,
} from "../dual-workspace/console.ts";
import {
  WorkspaceError,
  workspaceNetwork,
} from "../dual-workspace/protocol.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import type { WorkspaceRole } from "../dual-workspace/store.ts";
import { invitationCodeHash, newInvitationCode } from "./codes.ts";
import { providerConsoleAllowed } from "./feature.ts";
import {
  approveInputSchema,
  firstIssue,
  INVITATION_LIFETIME_MS,
  invitationInputSchema,
  isScopeSubset,
  MAX_OPEN_INVITATIONS,
  profileInputSchema,
  PROVIDER_SCOPES,
  scopeListSchema,
  COLLABORATORS,
  type Collaborators,
  type InvitationState,
  type ProviderNetwork,
  type ProviderScope,
  type RelationshipStatus,
} from "./protocol.ts";

// Who a provider is, and which clients it may work for, decided again on
// every request from the database and the signed-in session alone.
//
// A provider actor is a person signed in to a workspace whose organization
// the operator listed (feature.ts): its owner, or a teammate Dual confirms,
// with that teammate's own token, on this very request. Nothing a request
// names (an id in the address, a field in a body) widens that. Every read of
// a client goes through one SQL condition (LIVE_GRANT) that holds only while
// the grant is active, on this network, for this provider's organization and
// owner account, for a client workspace that is still active and still has
// the organization and owner the client's owner approved with, and, for a
// teammate, only where the client allowed the provider's team. A grant that
// fails any of these is treated as absent: the same 404 as an id that never
// existed.
//
// Clients' owners decide everything on their side in their own sessions:
// approving a code, narrowing scopes, revoking. Nothing here sends email or
// calls Dual on anyone's behalf.

export type ProviderProfile = {
  createdAt: number;
  displayName: string;
  supportContact: string | null;
  updatedAt: number;
};

export type ProviderActor = {
  email: string;
  network: ProviderNetwork;
  profile: ProviderProfile | null;
  role: WorkspaceRole;
  walletId: string;
  workspace: BoundWorkspace;
};

export type ReadyProviderActor = ProviderActor & { profile: ProviderProfile };

/** A client as its provider sees it: names, status and scopes, nothing of its records. */
export type ProviderClientGrant = {
  approvedAt: number;
  clientName: string;
  clientOrganizationId: string;
  clientWorkspaceId: string;
  closedAt: number | null;
  closedBySide: "client" | "provider" | null;
  collaborators: Collaborators;
  id: string;
  /** Active, and still bound to the client and provider it was approved for. */
  live: boolean;
  network: ProviderNetwork;
  scopes: ProviderScope[];
  status: RelationshipStatus;
  updatedAt: number;
};

/** The verified access a provider console page renders, resolved per request. */
export type ProviderConsoleAccess = {
  /** Only clients with live permission for operations status or billing usage. */
  clients: Array<{
    acceptedAt: number;
    billingGranted: boolean;
    grantId: string;
    name: string;
    operationsGranted: boolean;
    organizationId: string;
    workspaceId: string;
  }>;
  network: ProviderNetwork;
  providerWorkspaceId: string;
  actor: { email: string; role: WorkspaceRole; walletId: string };
  /** Every live grant this actor may use, whatever its scopes. */
  grants: ProviderClientGrant[];
  provider: {
    displayName: string;
    organizationId: string;
    organizationName: string;
    supportContact: string | null;
  };
};

export type ProviderEventKind =
  | "profile_saved"
  | "invitation_created"
  | "invitation_withdrawn"
  | "invitation_declined"
  | "grant_approved"
  | "grant_narrowed"
  | "grant_revoked"
  | "relationship_ended"
  | "package_created"
  | "package_updated"
  | "package_archived"
  | "package_mapped"
  | "package_unmapped"
  | "handoff_prepared"
  | "handoff_started"
  | "handoff_dismissed"
  | "handoff_cancelled";

export type EventActor = {
  email: string | null;
  role: WorkspaceRole;
  side: "client" | "provider";
  walletId: string;
  workspaceId: string;
};

export function currentNetwork(context: WorkspaceContext): ProviderNetwork {
  return workspaceNetwork(context.transport.bases);
}

export function notFound(what = "client"): WorkspaceError {
  return new WorkspaceError("not_found", `No such ${what}.`, 404);
}

function ownerOnly(): WorkspaceError {
  return new WorkspaceError(
    "forbidden",
    "Only the provider workspace’s owner can do this.",
    403,
  );
}

/** Runs `run` in one transaction on the context's pool. */
export function transaction<T>(
  database: DbExecutor,
  run: (tx: DbExecutor) => Promise<T>,
): Promise<T> {
  return withTransaction(run, database as DbPool);
}

export async function recordProviderEvent(
  database: DbExecutor,
  event: {
    actor: EventActor;
    at: number;
    clientWorkspaceId: string | null;
    detail?: Record<string, unknown>;
    kind: ProviderEventKind;
    network: ProviderNetwork;
    providerWorkspaceId: string;
    relationshipId: string | null;
    subjectId?: string | null;
  },
): Promise<void> {
  await database.query(
    `insert into public.managed_provider_events
       (network, provider_workspace_id, client_workspace_id, relationship_id,
        kind, actor_side, actor_workspace_id, actor_wallet_id, actor_role,
        actor_email, subject_id, detail, at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13)`,
    [
      event.network,
      event.providerWorkspaceId,
      event.clientWorkspaceId,
      event.relationshipId,
      event.kind,
      event.actor.side,
      event.actor.workspaceId,
      event.actor.walletId,
      event.actor.role,
      event.actor.email,
      event.subjectId ?? null,
      JSON.stringify(event.detail ?? {}),
      event.at,
    ],
  );
}

export function providerEventActor(actor: ProviderActor): EventActor {
  return {
    email: actor.email,
    role: actor.role,
    side: "provider",
    walletId: actor.walletId,
    workspaceId: actor.workspace.id,
  };
}

// ---------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------

type ProfileRow = {
  createdAt: number | string;
  displayName: string;
  supportContact: string | null;
  updatedAt: number | string;
};

async function readProfile(
  database: DbExecutor,
  workspace: BoundWorkspace,
  network: ProviderNetwork,
): Promise<ProviderProfile | null> {
  const row = await queryOne<ProfileRow>(
    database,
    `select display_name as "displayName", support_contact as "supportContact",
            created_at as "createdAt", updated_at as "updatedAt"
       from public.managed_provider_profiles
      where workspace_id = $1 and network = $2
        and organization_id = $3 and owner_wallet_id = $4`,
    [workspace.id, network, workspace.organizationId, workspace.walletId],
  );

  return row
    ? {
        createdAt: Number(row.createdAt),
        displayName: row.displayName,
        supportContact: row.supportContact,
        updatedAt: Number(row.updatedAt),
      }
    : null;
}

/**
 * The signed-in provider, decided now: a session on a listed workspace, its
 * owner or a teammate Dual confirms on this request. A teammate never acts
 * before the owner has set the provider up, and nothing a teammate can do
 * reaches a client that did not allow the provider's team.
 */
export async function resolveProviderActor(
  context: WorkspaceContext,
  token: string | null,
  options: { owner?: boolean } = {},
): Promise<ProviderActor> {
  const viewer = await requireWorkspaceViewer(context, token);
  const { role, session, workspace } = viewer;

  if (!providerConsoleAllowed(workspace.organizationId)) {
    throw new WorkspaceError(
      "not_found",
      "There is no provider console for this workspace.",
      404,
    );
  }

  const walletId = session.row.walletId;

  if (!walletId) {
    throw new WorkspaceError(
      "session_required",
      "Sign in to your workspace.",
      401,
    );
  }

  const network = currentNetwork(context);
  const profile = await readProfile(context.database, workspace, network);

  if (options.owner && role !== "owner") {
    throw ownerOnly();
  }

  if (role !== "owner" && !profile) {
    throw new WorkspaceError(
      "not_found",
      "There is no provider console for this workspace.",
      404,
    );
  }

  return {
    email: session.secrets.email,
    network,
    profile,
    role,
    walletId,
    workspace,
  };
}

export function requireReady(actor: ProviderActor): ReadyProviderActor {
  if (!actor.profile) {
    throw new WorkspaceError(
      "wrong_step",
      "Set up your provider profile first.",
      409,
    );
  }

  return actor as ReadyProviderActor;
}

export async function saveProviderProfile(
  context: WorkspaceContext,
  token: string | null,
  body: Record<string, unknown>,
): Promise<ProviderProfile> {
  const actor = await resolveProviderActor(context, token, { owner: true });
  const parsed = profileInputSchema.safeParse(body);

  if (!parsed.success) {
    throw new WorkspaceError(
      "invalid_request",
      firstIssue(parsed.error, "Give a display name of 2 to 80 characters."),
      400,
    );
  }

  const now = context.now();

  await transaction(context.database, async (tx) => {
    const saved = await tx.query(
      `insert into public.managed_provider_profiles
         (workspace_id, organization_id, owner_wallet_id, network,
          display_name, support_contact, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $7)
       on conflict (workspace_id) do update
         set display_name = excluded.display_name,
             support_contact = excluded.support_contact,
             updated_at = excluded.updated_at
       where managed_provider_profiles.organization_id = excluded.organization_id
         and managed_provider_profiles.owner_wallet_id = excluded.owner_wallet_id
         and managed_provider_profiles.network = excluded.network`,
      [
        actor.workspace.id,
        actor.workspace.organizationId,
        actor.workspace.walletId,
        actor.network,
        parsed.data.displayName,
        parsed.data.supportContact,
        now,
      ],
    );

    if (saved.rowCount !== 1) {
      // A profile saved for another organization or network is never reused.
      throw new WorkspaceError(
        "forbidden",
        "This workspace’s provider profile belongs to another organization or network.",
        403,
      );
    }

    await recordProviderEvent(tx, {
      actor: providerEventActor(actor),
      at: now,
      clientWorkspaceId: null,
      detail: { displayName: parsed.data.displayName },
      kind: "profile_saved",
      network: actor.network,
      providerWorkspaceId: actor.workspace.id,
      relationshipId: null,
    });
  });

  const saved = await readProfile(
    context.database,
    actor.workspace,
    actor.network,
  );

  if (!saved) throw new Error("The provider profile was not stored.");

  return saved;
}

/**
 * The SQL condition for a grant a provider actor may use right now.
 * $1 provider workspace, $2 network, $3 provider organization,
 * $4 provider owner account, $5 whether the actor is the owner.
 */
const LIVE_GRANT = `r.status = 'active'
  and r.provider_workspace_id = $1 and r.network = $2
  and r.provider_organization_id = $3 and r.provider_owner_wallet_id = $4
  and ($5::boolean or r.collaborators = 'team')
  and exists (
    select 1 from public.dual_workspaces p
     where p.id = r.provider_workspace_id and p.status = 'active'
       and p.organization_id = r.provider_organization_id
       and p.wallet_id = r.provider_owner_wallet_id
  )
  and c.status = 'active'
  and c.organization_id = r.client_organization_id
  and c.wallet_id = r.client_owner_wallet_id`;

export function grantParams(actor: ProviderActor): unknown[] {
  return [
    actor.workspace.id,
    actor.network,
    actor.workspace.organizationId,
    actor.workspace.walletId,
    actor.role === "owner",
  ];
}

/** The live-grant condition, for other modules' scoped queries over `r` and `c`. */
export const LIVE_GRANT_SQL = LIVE_GRANT;

type GrantRow = {
  approvedAt: number | string;
  clientName: string;
  clientOrganizationId: string;
  clientWorkspaceId: string;
  closedAt: number | string | null;
  closedBySide: "client" | "provider" | null;
  collaborators: Collaborators;
  id: string;
  live: boolean;
  network: ProviderNetwork;
  scopes: string[];
  status: RelationshipStatus;
  updatedAt: number | string;
};

const GRANT_COLUMNS = `r.id, r.network, r.client_workspace_id as "clientWorkspaceId",
  r.client_organization_id as "clientOrganizationId",
  c.organization_name as "clientName", r.scopes, r.collaborators, r.status,
  r.approved_at as "approvedAt", r.updated_at as "updatedAt",
  r.closed_at as "closedAt", r.closed_by_side as "closedBySide"`;

function mapGrant(row: GrantRow): ProviderClientGrant {
  return {
    approvedAt: Number(row.approvedAt),
    clientName: row.clientName,
    clientOrganizationId: row.clientOrganizationId,
    clientWorkspaceId: row.clientWorkspaceId,
    closedAt: row.closedAt === null ? null : Number(row.closedAt),
    closedBySide: row.closedBySide,
    collaborators: row.collaborators === "team" ? "team" : "owner",
    id: row.id,
    live: row.live === true,
    network: row.network,
    scopes: PROVIDER_SCOPES.filter((scope) => row.scopes.includes(scope)),
    status: row.status,
    updatedAt: Number(row.updatedAt),
  };
}

/** The live grants this actor may use, any scope, newest first. */
export async function listLiveGrants(
  database: DbExecutor,
  actor: ProviderActor,
): Promise<ProviderClientGrant[]> {
  const rows = await queryMany<GrantRow>(
    database,
    `select ${GRANT_COLUMNS}, true as live
       from public.managed_provider_relationships r
       join public.dual_workspaces c on c.id = r.client_workspace_id
      where ${LIVE_GRANT}
      order by r.approved_at desc, r.id
      limit 200`,
    grantParams(actor),
  );

  return rows.map(mapGrant);
}

/**
 * Every relationship this actor may see listed, history included. A
 * teammate sees only relationships whose client allowed the team. Ended,
 * revoked or no longer bound ones say so and show nothing of the client
 * beyond its name.
 */
export async function listProviderRelationships(
  database: DbExecutor,
  actor: ProviderActor,
): Promise<ProviderClientGrant[]> {
  const rows = await queryMany<GrantRow>(
    database,
    `select ${GRANT_COLUMNS},
            (r.status = 'active' and c.status = 'active'
             and c.organization_id = r.client_organization_id
             and c.wallet_id = r.client_owner_wallet_id) as live
       from public.managed_provider_relationships r
       join public.dual_workspaces c on c.id = r.client_workspace_id
      where r.provider_workspace_id = $1 and r.network = $2
        and r.provider_organization_id = $3 and r.provider_owner_wallet_id = $4
        and ($5::boolean or r.collaborators = 'team')
      order by (r.status = 'active') desc, r.approved_at desc, r.id
      limit 200`,
    grantParams(actor),
  );

  return rows.map(mapGrant);
}

/**
 * One live grant this actor may use, or the same 404 whether the id never
 * existed, belongs to another provider, was revoked or ended, is on another
 * network, or no longer matches the client it was approved for. With a
 * scope, a live grant without it is refused as such.
 */
export async function requireLiveGrant(
  database: DbExecutor,
  actor: ProviderActor,
  relationshipId: unknown,
  scope?: ProviderScope,
): Promise<ProviderClientGrant> {
  if (typeof relationshipId !== "string" || !UUID.test(relationshipId)) {
    throw notFound();
  }

  const row = await queryOne<GrantRow>(
    database,
    `select ${GRANT_COLUMNS}, true as live
       from public.managed_provider_relationships r
       join public.dual_workspaces c on c.id = r.client_workspace_id
      where r.id = $6 and ${LIVE_GRANT}`,
    [...grantParams(actor), relationshipId],
  );

  if (!row) throw notFound();

  const grant = mapGrant(row);

  if (scope && !grant.scopes.includes(scope)) {
    throw new WorkspaceError(
      "forbidden",
      `${grant.clientName} has not allowed this.`,
      403,
    );
  }

  return grant;
}

/** One relationship as history (any status), for its own page. */
export async function readProviderRelationship(
  database: DbExecutor,
  actor: ProviderActor,
  relationshipId: unknown,
): Promise<ProviderClientGrant> {
  if (typeof relationshipId !== "string" || !UUID.test(relationshipId)) {
    throw notFound();
  }

  const row = await queryOne<GrantRow>(
    database,
    `select ${GRANT_COLUMNS},
            (r.status = 'active' and c.status = 'active'
             and c.organization_id = r.client_organization_id
             and c.wallet_id = r.client_owner_wallet_id) as live
       from public.managed_provider_relationships r
       join public.dual_workspaces c on c.id = r.client_workspace_id
      where r.id = $6
        and r.provider_workspace_id = $1 and r.network = $2
        and r.provider_organization_id = $3 and r.provider_owner_wallet_id = $4
        and ($5::boolean or r.collaborators = 'team')`,
    [...grantParams(actor), relationshipId],
  );

  if (!row) throw notFound();

  return mapGrant(row);
}

export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The access a provider console page renders. Null when there is none. */
export async function resolveProviderConsoleAccess(
  context: WorkspaceContext,
  token: string | null,
): Promise<ProviderConsoleAccess | null> {
  let actor: ProviderActor;

  try {
    actor = await resolveProviderActor(context, token);
  } catch (error) {
    if (error instanceof WorkspaceError) return null;
    throw error;
  }

  if (!actor.profile) return null;

  return consoleAccessFor(context.database, requireReady(actor));
}

export async function consoleAccessFor(
  database: DbExecutor,
  actor: ReadyProviderActor,
): Promise<ProviderConsoleAccess> {
  const grants = await listLiveGrants(database, actor);

  return {
    actor: { email: actor.email, role: actor.role, walletId: actor.walletId },
    clients: grants
      .map((grant) => ({
        acceptedAt: grant.approvedAt,
        billingGranted: grant.scopes.includes("billing:usage"),
        grantId: grant.id,
        name: grant.clientName,
        operationsGranted: grant.scopes.includes("operations:metadata"),
        organizationId: grant.clientOrganizationId,
        workspaceId: grant.clientWorkspaceId,
      }))
      .filter((client) => client.operationsGranted || client.billingGranted),
    grants,
    network: actor.network,
    provider: {
      displayName: actor.profile.displayName,
      organizationId: actor.workspace.organizationId,
      organizationName: actor.workspace.organizationName,
      supportContact: actor.profile.supportContact,
    },
    providerWorkspaceId: actor.workspace.id,
  };
}

// ---------------------------------------------------------------------------
// Invitations (provider side)
// ---------------------------------------------------------------------------

export type ProviderInvitationView = {
  clientLabel: string;
  codeHint: string;
  collaborators: Collaborators;
  createdAt: number;
  expiresAt: number;
  id: string;
  requestedScopes: ProviderScope[];
  /** "expired" for an open one past its time. */
  state: InvitationState | "expired";
};

type InvitationRow = {
  clientLabel: string;
  codeHint: string;
  collaborators: Collaborators;
  createdAt: number | string;
  expiresAt: number | string;
  id: string;
  requestedScopes: string[];
  state: InvitationState;
};

function mapInvitation(
  row: InvitationRow,
  now: number,
): ProviderInvitationView {
  const expiresAt = Number(row.expiresAt);

  return {
    clientLabel: row.clientLabel,
    codeHint: row.codeHint,
    collaborators: row.collaborators === "team" ? "team" : "owner",
    createdAt: Number(row.createdAt),
    expiresAt,
    id: row.id,
    requestedScopes: PROVIDER_SCOPES.filter((scope) =>
      row.requestedScopes.includes(scope),
    ),
    state: row.state === "open" && expiresAt <= now ? "expired" : row.state,
  };
}

const INVITATION_COLUMNS = `id, client_label as "clientLabel", code_hint as "codeHint",
  requested_scopes as "requestedScopes", collaborators, state,
  created_at as "createdAt", expires_at as "expiresAt"`;

export async function listProviderInvitations(
  database: DbExecutor,
  actor: ProviderActor,
  now: number,
): Promise<ProviderInvitationView[]> {
  if (actor.role !== "owner") return [];

  const rows = await queryMany<InvitationRow>(
    database,
    `select ${INVITATION_COLUMNS}
       from public.managed_provider_invitations
      where provider_workspace_id = $1 and network = $2
        and provider_organization_id = $3
      order by (state = 'open' and expires_at > $4) desc, created_at desc
      limit 50`,
    [actor.workspace.id, actor.network, actor.workspace.organizationId, now],
  );

  return rows.map((row) => mapInvitation(row, now));
}

export async function createInvitation(
  context: WorkspaceContext,
  token: string | null,
  body: Record<string, unknown>,
): Promise<{ code: string; invitation: ProviderInvitationView }> {
  const actor = requireReady(
    await resolveProviderActor(context, token, { owner: true }),
  );
  const parsed = invitationInputSchema.safeParse(body);

  if (!parsed.success) {
    throw new WorkspaceError(
      "invalid_request",
      firstIssue(parsed.error, "Name the client and choose what to ask for."),
      400,
    );
  }

  const now = context.now();
  const code = newInvitationCode();
  const id = randomUUID();

  const row = await transaction(context.database, async (tx) => {
    // One provider at a time, so the count below cannot be raced past.
    await tx.query(
      `select 1 from public.managed_provider_profiles where workspace_id = $1 for update`,
      [actor.workspace.id],
    );

    const open = await queryOne<{ total: number }>(
      tx,
      `select count(*)::int as total from public.managed_provider_invitations
        where provider_workspace_id = $1 and state = 'open' and expires_at > $2`,
      [actor.workspace.id, now],
    );

    if ((open?.total ?? 0) >= MAX_OPEN_INVITATIONS) {
      throw new WorkspaceError(
        "rate_limited",
        `You have ${String(MAX_OPEN_INVITATIONS)} open invitations. Withdraw one first.`,
        429,
      );
    }

    const inserted = await queryOne<InvitationRow>(
      tx,
      `insert into public.managed_provider_invitations
         (id, provider_workspace_id, provider_organization_id, network,
          code_hash, code_hint, client_label, requested_scopes, collaborators,
          state, created_by_wallet_id, created_at, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, 'open', $10, $11, $12)
       returning ${INVITATION_COLUMNS}`,
      [
        id,
        actor.workspace.id,
        actor.workspace.organizationId,
        actor.network,
        code.hash,
        code.hint,
        parsed.data.clientLabel,
        parsed.data.scopes,
        parsed.data.collaborators,
        actor.walletId,
        now,
        now + INVITATION_LIFETIME_MS,
      ],
    );

    await recordProviderEvent(tx, {
      actor: providerEventActor(actor),
      at: now,
      clientWorkspaceId: null,
      detail: {
        clientLabel: parsed.data.clientLabel,
        collaborators: parsed.data.collaborators,
        scopes: parsed.data.scopes,
      },
      kind: "invitation_created",
      network: actor.network,
      providerWorkspaceId: actor.workspace.id,
      relationshipId: null,
      subjectId: id,
    });

    return inserted;
  });

  if (!row) throw new Error("The invitation was not stored.");

  return { code: code.code, invitation: mapInvitation(row, now) };
}

export async function withdrawInvitation(
  context: WorkspaceContext,
  token: string | null,
  invitationId: unknown,
): Promise<void> {
  const actor = requireReady(
    await resolveProviderActor(context, token, { owner: true }),
  );

  if (typeof invitationId !== "string" || !UUID.test(invitationId)) {
    throw notFound("invitation");
  }

  const now = context.now();

  await transaction(context.database, async (tx) => {
    const row = await queryOne<{ id: string; clientLabel: string }>(
      tx,
      `update public.managed_provider_invitations
          set state = 'withdrawn', resolved_at = $5
        where id = $1 and provider_workspace_id = $2 and network = $3
          and provider_organization_id = $4 and state = 'open'
        returning id, client_label as "clientLabel"`,
      [
        invitationId,
        actor.workspace.id,
        actor.network,
        actor.workspace.organizationId,
        now,
      ],
    );

    if (!row) throw notFound("open invitation");

    await recordProviderEvent(tx, {
      actor: providerEventActor(actor),
      at: now,
      clientWorkspaceId: null,
      detail: { clientLabel: row.clientLabel },
      kind: "invitation_withdrawn",
      network: actor.network,
      providerWorkspaceId: actor.workspace.id,
      relationshipId: null,
      subjectId: row.id,
    });
  });
}

/** Ends a relationship from the provider's side; the client's history keeps it. */
export async function endRelationship(
  context: WorkspaceContext,
  token: string | null,
  relationshipId: unknown,
  body: Record<string, unknown>,
): Promise<void> {
  const actor = requireReady(
    await resolveProviderActor(context, token, { owner: true }),
  );

  if (body.confirm !== true) {
    throw new WorkspaceError(
      "invalid_request",
      "Confirm that you want to end this client relationship.",
      400,
    );
  }

  if (typeof relationshipId !== "string" || !UUID.test(relationshipId)) {
    throw notFound();
  }

  const now = context.now();

  await transaction(context.database, async (tx) => {
    const ended = await queryOne<{ clientWorkspaceId: string }>(
      tx,
      `update public.managed_provider_relationships
          set status = 'ended', closed_at = $6, closed_by_side = 'provider',
              closed_by_wallet_id = $7, updated_at = $6
        where id = $1 and status = 'active'
          and provider_workspace_id = $2 and network = $3
          and provider_organization_id = $4 and provider_owner_wallet_id = $5
        returning client_workspace_id as "clientWorkspaceId"`,
      [
        relationshipId,
        actor.workspace.id,
        actor.network,
        actor.workspace.organizationId,
        actor.workspace.walletId,
        now,
        actor.walletId,
      ],
    );

    if (!ended) throw notFound();

    const cancelled = await cancelReadyHandoffs(tx, relationshipId, now, {
      side: "provider",
      walletId: actor.walletId,
    });

    await recordProviderEvent(tx, {
      actor: providerEventActor(actor),
      at: now,
      clientWorkspaceId: ended.clientWorkspaceId,
      detail: { cancelledHandoffs: cancelled },
      kind: "relationship_ended",
      network: actor.network,
      providerWorkspaceId: actor.workspace.id,
      relationshipId,
    });
  });
}

export async function cancelReadyHandoffs(
  tx: DbExecutor,
  relationshipId: string,
  now: number,
  by: { side: "client" | "provider"; walletId: string },
): Promise<number> {
  const result = await tx.query(
    `update public.managed_provider_handoffs
        set state = 'cancelled', resolved_at = $2, resolved_by_side = $3,
            resolved_by_wallet_id = $4
      where relationship_id = $1 and state = 'ready'`,
    [relationshipId, now, by.side, by.walletId],
  );

  return result.rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// The client's side: approving, narrowing and revoking, by its own owner
// ---------------------------------------------------------------------------

export type ClientOwner = {
  email: string;
  network: ProviderNetwork;
  walletId: string;
  workspace: BoundWorkspace;
};

/** The client workspace's own owner, signed in; never a teammate. */
export async function requireClientOwner(
  context: WorkspaceContext,
  token: string | null,
): Promise<ClientOwner> {
  const { session, workspace } = await requireActiveWorkspace(context, token);

  return {
    email: session.secrets.email,
    network: currentNetwork(context),
    walletId: workspace.walletId,
    workspace,
  };
}

function clientEventActor(owner: ClientOwner): EventActor {
  return {
    email: owner.email,
    role: "owner",
    side: "client",
    walletId: owner.walletId,
    workspaceId: owner.workspace.id,
  };
}

export type InvitationPreview = {
  clientLabel: string;
  collaborators: Collaborators;
  expiresAt: number;
  provider: {
    displayName: string;
    organizationId: string;
    organizationName: string;
    supportContact: string | null;
  };
  requestedScopes: ProviderScope[];
};

type OpenInvitationRow = {
  clientLabel: string;
  collaborators: Collaborators;
  displayName: string;
  expiresAt: number | string;
  id: string;
  providerOrganizationId: string;
  providerName: string;
  providerOwnerWalletId: string;
  providerWorkspaceId: string;
  requestedScopes: string[];
  supportContact: string | null;
};

const UNUSABLE_CODE =
  "This code is not valid any more. Ask the provider for a new one.";

/**
 * The open invitation a code names, from a provider that is still listed,
 * set up and bound to the same organization and owner. Every reason it is
 * not usable gets the same answer.
 */
async function openInvitationFor(
  database: DbExecutor,
  owner: ClientOwner,
  code: unknown,
  now: number,
  lock: boolean,
): Promise<OpenInvitationRow> {
  const hash = invitationCodeHash(code);

  if (!hash) {
    throw new WorkspaceError(
      "invalid_request",
      "Enter the 20-character code the provider gave you.",
      400,
    );
  }

  const row = await queryOne<OpenInvitationRow>(
    database,
    `select i.id, i.client_label as "clientLabel", i.collaborators,
            i.requested_scopes as "requestedScopes", i.expires_at as "expiresAt",
            i.provider_workspace_id as "providerWorkspaceId",
            w.organization_id as "providerOrganizationId",
            w.organization_name as "providerName",
            w.wallet_id as "providerOwnerWalletId",
            p.display_name as "displayName", p.support_contact as "supportContact"
       from public.managed_provider_invitations i
       join public.dual_workspaces w on w.id = i.provider_workspace_id
       join public.managed_provider_profiles p
         on p.workspace_id = i.provider_workspace_id and p.network = i.network
      where i.code_hash = $1 and i.network = $2 and i.state = 'open'
        and i.expires_at > $3
        and w.status = 'active'
        and w.organization_id = i.provider_organization_id
        and p.organization_id = w.organization_id
        and p.owner_wallet_id = w.wallet_id
      ${lock ? "for update of i" : ""}`,
    [hash, owner.network, now],
  );

  if (!row || !providerConsoleAllowed(row.providerOrganizationId)) {
    throw new WorkspaceError("not_found", UNUSABLE_CODE, 404);
  }

  if (
    row.providerWorkspaceId === owner.workspace.id ||
    row.providerOrganizationId === owner.workspace.organizationId
  ) {
    throw new WorkspaceError(
      "invalid_request",
      "This code is for connecting another business to your provider console, not your own.",
      400,
    );
  }

  return row;
}

export async function previewInvitation(
  context: WorkspaceContext,
  token: string | null,
  code: unknown,
): Promise<InvitationPreview> {
  const owner = await requireClientOwner(context, token);
  const row = await openInvitationFor(
    context.database,
    owner,
    code,
    context.now(),
    false,
  );
  await requireNotConnected(context.database, row.providerWorkspaceId, owner);

  return {
    clientLabel: row.clientLabel,
    collaborators: row.collaborators === "team" ? "team" : "owner",
    expiresAt: Number(row.expiresAt),
    provider: {
      displayName: row.displayName,
      organizationId: row.providerOrganizationId,
      organizationName: row.providerName,
      supportContact: row.supportContact,
    },
    requestedScopes: PROVIDER_SCOPES.filter((scope) =>
      row.requestedScopes.includes(scope),
    ),
  };
}

async function requireNotConnected(
  database: DbExecutor,
  providerWorkspaceId: string,
  owner: ClientOwner,
) {
  const existing = await queryOne<{ id: string }>(
    database,
    `select id from public.managed_provider_relationships
      where provider_workspace_id = $1 and client_workspace_id = $2
        and status = 'active'`,
    [providerWorkspaceId, owner.workspace.id],
  );

  if (existing) {
    throw new WorkspaceError(
      "invalid_request",
      "This provider is already connected to your workspace. Change or revoke its access below.",
      409,
    );
  }
}

export async function approveInvitation(
  context: WorkspaceContext,
  token: string | null,
  body: Record<string, unknown>,
): Promise<{ relationshipId: string }> {
  const parsed = approveInputSchema.safeParse(body);

  if (!parsed.success) {
    throw new WorkspaceError(
      "invalid_request",
      body.confirm === true
        ? firstIssue(parsed.error, "Choose what to allow, then approve.")
        : "Confirm that you allow this provider the access shown.",
      400,
    );
  }

  const owner = await requireClientOwner(context, token);
  const now = context.now();
  const relationshipId = randomUUID();

  try {
    await transaction(context.database, async (tx) => {
      const row = await openInvitationFor(
        tx,
        owner,
        parsed.data.code,
        now,
        true,
      );
      const requested = PROVIDER_SCOPES.filter((scope) =>
        row.requestedScopes.includes(scope),
      );

      if (!isScopeSubset(parsed.data.scopes, requested)) {
        throw new WorkspaceError(
          "invalid_request",
          "You can allow only what the provider asked for, or less.",
          400,
        );
      }

      if (
        parsed.data.collaborators === "team" &&
        row.collaborators !== "team"
      ) {
        throw new WorkspaceError(
          "invalid_request",
          "The provider asked for its owner only; you cannot widen that.",
          400,
        );
      }

      await requireNotConnected(tx, row.providerWorkspaceId, owner);

      await tx.query(
        `insert into public.managed_provider_relationships
           (id, network, provider_workspace_id, provider_organization_id,
            provider_owner_wallet_id, client_workspace_id, client_organization_id,
            client_owner_wallet_id, scopes, collaborators, status, invitation_id,
            approved_at, approved_by_wallet_id, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, 'active', $11,
                 $12, $8, $12)`,
        [
          relationshipId,
          owner.network,
          row.providerWorkspaceId,
          row.providerOrganizationId,
          row.providerOwnerWalletId,
          owner.workspace.id,
          owner.workspace.organizationId,
          owner.walletId,
          parsed.data.scopes,
          parsed.data.collaborators,
          row.id,
          now,
        ],
      );
      await tx.query(
        `update public.managed_provider_invitations
            set state = 'accepted', resolved_at = $2
          where id = $1 and state = 'open'`,
        [row.id, now],
      );
      await recordProviderEvent(tx, {
        actor: clientEventActor(owner),
        at: now,
        clientWorkspaceId: owner.workspace.id,
        detail: {
          collaborators: parsed.data.collaborators,
          requestedScopes: requested,
          scopes: parsed.data.scopes,
        },
        kind: "grant_approved",
        network: owner.network,
        providerWorkspaceId: row.providerWorkspaceId,
        relationshipId,
        subjectId: row.id,
      });
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new WorkspaceError(
        "invalid_request",
        "This provider is already connected to your workspace.",
        409,
      );
    }

    throw error;
  }

  return { relationshipId };
}

export async function declineInvitation(
  context: WorkspaceContext,
  token: string | null,
  code: unknown,
): Promise<void> {
  const owner = await requireClientOwner(context, token);
  const now = context.now();

  await transaction(context.database, async (tx) => {
    const row = await openInvitationFor(tx, owner, code, now, true);

    await tx.query(
      `update public.managed_provider_invitations
          set state = 'declined', resolved_at = $2
        where id = $1 and state = 'open'`,
      [row.id, now],
    );
    await recordProviderEvent(tx, {
      actor: clientEventActor(owner),
      at: now,
      clientWorkspaceId: owner.workspace.id,
      detail: { clientLabel: row.clientLabel },
      kind: "invitation_declined",
      network: owner.network,
      providerWorkspaceId: row.providerWorkspaceId,
      relationshipId: null,
      subjectId: row.id,
    });
  });
}

type ClientRelationshipRow = {
  id: string;
  providerWorkspaceId: string;
  scopes: string[];
  collaborators: Collaborators;
};

async function lockClientRelationship(
  tx: DbExecutor,
  owner: ClientOwner,
  relationshipId: unknown,
): Promise<ClientRelationshipRow> {
  if (typeof relationshipId !== "string" || !UUID.test(relationshipId)) {
    throw notFound("provider");
  }

  const row = await queryOne<ClientRelationshipRow>(
    tx,
    `select id, provider_workspace_id as "providerWorkspaceId", scopes, collaborators
       from public.managed_provider_relationships
      where id = $1 and client_workspace_id = $2 and network = $3
        and client_organization_id = $4 and client_owner_wallet_id = $5
        and status = 'active'
      for update`,
    [
      relationshipId,
      owner.workspace.id,
      owner.network,
      owner.workspace.organizationId,
      owner.walletId,
    ],
  );

  if (!row) throw notFound("provider");

  return row;
}

/** The client's owner revokes a provider's access, at once and for good. */
export async function revokeRelationship(
  context: WorkspaceContext,
  token: string | null,
  relationshipId: unknown,
  body: Record<string, unknown>,
): Promise<void> {
  if (body.confirm !== true) {
    throw new WorkspaceError(
      "invalid_request",
      "Confirm that you want to revoke this provider’s access.",
      400,
    );
  }

  const owner = await requireClientOwner(context, token);
  const now = context.now();

  await transaction(context.database, async (tx) => {
    const row = await lockClientRelationship(tx, owner, relationshipId);

    await tx.query(
      `update public.managed_provider_relationships
          set status = 'revoked', closed_at = $2, closed_by_side = 'client',
              closed_by_wallet_id = $3, updated_at = $2
        where id = $1 and status = 'active'`,
      [row.id, now, owner.walletId],
    );

    const cancelled = await cancelReadyHandoffs(tx, row.id, now, {
      side: "client",
      walletId: owner.walletId,
    });

    await recordProviderEvent(tx, {
      actor: clientEventActor(owner),
      at: now,
      clientWorkspaceId: owner.workspace.id,
      detail: { cancelledHandoffs: cancelled },
      kind: "grant_revoked",
      network: owner.network,
      providerWorkspaceId: row.providerWorkspaceId,
      relationshipId: row.id,
    });
  });
}

/**
 * The client's owner narrows a grant: fewer scopes, or the provider's owner
 * only. Widening needs a new code from the provider. Withdrawing
 * handoffs:prepare cancels handoffs still waiting; withdrawing
 * templates:read removes the provider's template mappings for this client.
 */
export async function narrowRelationship(
  context: WorkspaceContext,
  token: string | null,
  relationshipId: unknown,
  body: Record<string, unknown>,
): Promise<void> {
  const scopes = scopeListSchema.safeParse(body.scopes);
  const collaborators = (COLLABORATORS as readonly unknown[]).includes(
    body.collaborators,
  )
    ? (body.collaborators as Collaborators)
    : null;

  if (!scopes.success || !collaborators) {
    throw new WorkspaceError(
      "invalid_request",
      "Choose what this provider may still do.",
      400,
    );
  }

  const owner = await requireClientOwner(context, token);
  const now = context.now();

  await transaction(context.database, async (tx) => {
    const row = await lockClientRelationship(tx, owner, relationshipId);
    const current = PROVIDER_SCOPES.filter((scope) =>
      row.scopes.includes(scope),
    );

    if (
      !isScopeSubset(scopes.data, current) ||
      (collaborators === "team" && row.collaborators !== "team")
    ) {
      throw new WorkspaceError(
        "invalid_request",
        "You can only narrow access here. Ask the provider for a new code to allow more.",
        400,
      );
    }

    const removed = current.filter((scope) => !scopes.data.includes(scope));

    if (removed.length === 0 && collaborators === row.collaborators) {
      return;
    }

    await tx.query(
      `update public.managed_provider_relationships
          set scopes = $2::text[], collaborators = $3, updated_at = $4
        where id = $1 and status = 'active'`,
      [row.id, scopes.data, collaborators, now],
    );

    let cancelled = 0;

    if (removed.includes("handoffs:prepare")) {
      cancelled = await cancelReadyHandoffs(tx, row.id, now, {
        side: "client",
        walletId: owner.walletId,
      });
    }

    if (removed.includes("templates:read")) {
      await tx.query(
        `delete from public.managed_provider_package_mappings where relationship_id = $1`,
        [row.id],
      );
    }

    await recordProviderEvent(tx, {
      actor: clientEventActor(owner),
      at: now,
      clientWorkspaceId: owner.workspace.id,
      detail: {
        cancelledHandoffs: cancelled,
        collaborators,
        removedScopes: removed,
        scopes: scopes.data,
      },
      kind: "grant_narrowed",
      network: owner.network,
      providerWorkspaceId: row.providerWorkspaceId,
      relationshipId: row.id,
    });
  });
}

/** Whether this workspace has ever been any provider's client. */
export async function hasClientRelationships(
  database: DbExecutor,
  workspaceId: string,
): Promise<boolean> {
  const row = await queryOne<{ found: boolean }>(
    database,
    `select exists (
       select 1 from public.managed_provider_relationships where client_workspace_id = $1
     ) as found`,
    [workspaceId],
  );

  return row?.found === true;
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}
