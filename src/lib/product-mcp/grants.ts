import { WorkspaceScopeRequired } from "./scope-challenge.ts";
import { randomBytes } from "node:crypto";
import { z } from "zod";

import { verifiedPrivateRequester } from "../agent-job-requests/authority.ts";
import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import {
  identityRead,
  senderPresenceForGrant,
  type SenderPresence,
} from "../dual-tenant/authority.ts";
import {
  requireTenantContext,
  type TenantContext,
} from "../dual-tenant/context.ts";
import { parseProvedAccount } from "../dual-tenant/contract.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { sameAddress } from "../dual-tenant/snapshot.ts";
import { readWorkspaceMode } from "../dual-workspace/config.ts";
import { sessionIdFor } from "../dual-workspace/crypto.ts";
import {
  SESSION_LIMITS,
  workspaceNetwork,
  type WorkspaceNetwork,
} from "../dual-workspace/protocol.ts";
import {
  loadGrantedSession,
  readSessionToken,
} from "../dual-workspace/session.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { currentSignuDocApp } from "../signudoc-app.ts";
import {
  isLocalDeployment,
  resolveAppUrl,
  type EnvSource,
} from "../utils/env.ts";
import {
  accessDurations,
  isHostedReviewFlowScope,
  workspaceMcpScopes,
  supportedWorkspaceMcpScopes,
  type HostedJobScope,
  type HostedReviewFlowScope,
  type WorkspaceGrantSummary,
  type WorkspaceMcpScope,
} from "./grant-options.ts";

export type { WorkspaceMcpScope } from "./grant-options.ts";

export type WorkspaceMcpInstallation = {
  origin: string;
  network: WorkspaceNetwork;
};
type Installation = WorkspaceMcpInstallation;

export function workspaceMcpInstallation(
  env: EnvSource = process.env,
): Installation | null {
  try {
    const mode = readWorkspaceMode(env);
    const appUrl = resolveAppUrl(env);
    if (mode.state !== "on" || !appUrl) return null;
    const url = new URL(appUrl);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      return null;
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && isLocalDeployment(env))
    )
      return null;
    return { origin: url.origin, network: workspaceNetwork(mode.config.bases) };
  } catch {
    return null;
  }
}

/** Never infer the issuing installation from a forwarded header or from an agent argument. */
export function workspaceMcpRequestInstallation(
  request: Request,
  allowQuery = false,
): Installation | null {
  const installation = workspaceMcpInstallation();
  const url = new URL(request.url);
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  return installation &&
    url.origin === installation.origin &&
    (allowQuery || !url.search) &&
    !url.hash &&
    !url.username &&
    !url.password &&
    (host === null || host.toLowerCase() === url.host) &&
    (origin === null || origin === installation.origin)
    ? installation
    : null;
}

const grantMutation = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create"),
    expectedWorkspace: z.string().min(1).max(200),
    id: z.uuid(),
    name: z.string().trim().min(1).max(64),
    scopes: z
      .array(z.enum(workspaceMcpScopes))
      .min(1)
      .max(workspaceMcpScopes.length)
      .refine((values) => new Set(values).size === values.length),
    minutes: z.literal(accessDurations),
  }),
  z.strictObject({
    action: z.literal("revoke"),
    expectedWorkspace: z.string().min(1).max(200),
    id: z.uuid(),
  }),
]);

function credentialRequired() {
  return new TenantError(
    "forbidden",
    "Use an active bearer token issued in Workspace agent access.",
    401,
  );
}

// A live organization lookup also catches transfers since login. The account
// read detects a disabled or changed identity even for a local draft or read.
export async function confirmWorkspaceMcpOwner(
  context: TenantContext,
  presence: SenderPresence,
) {
  const [accountJson] = await Promise.all([
    identityRead(context, presence, "readAccount", "your account"),
    verifiedPrivateRequester(presence),
  ]);
  const account = parseProvedAccount(accountJson);
  if (
    account.id !== presence.workspace.walletId ||
    !sameAddress(account.address, presence.workspace.walletAddress) ||
    account.disabled ||
    !account.emailVerified
  ) {
    throw new TenantError(
      "identity_unproved",
      "Dual could not confirm the signed-in owner of this workspace.",
      403,
    );
  }
}

export function workspaceMcpOwnerInstallation(
  request: Request,
  context: TenantContext,
  presence: SenderPresence,
  expectedPath = "/api/workspace/agent-access",
  allowQuery = false,
): Installation {
  const installation = workspaceMcpRequestInstallation(request, allowQuery);
  const session = presence.session;
  const cookie = readSessionToken(request, context.workspace);
  // Only tenantOwnerRead/tenantWrite supply a browser session. A delegated
  // presence deliberately has no cookie, even inside the application.
  if (
    !installation ||
    installation.network !== workspaceNetwork(context.transport.bases) ||
    new URL(request.url).pathname !== expectedPath ||
    request.headers.has("authorization") ||
    session.row.role !== "owner" ||
    !cookie ||
    !("token" in session) ||
    cookie !== session.token ||
    sessionIdFor(cookie) !== session.row.id ||
    (request.method === "POST" &&
      request.headers.get("origin") !== installation.origin)
  ) {
    throw new TenantError(
      "forbidden",
      "Manage agent access while signed in as the workspace owner on this site.",
      403,
    );
  }
  return installation;
}

// Keep a single definition of the current owner/session binding at the
// database boundary, including when the browser signs out during a Dual read.
const ownerSessionSource = `from public.dual_workspace_sessions s
  join public.dual_workspaces w on w.id = s.workspace_id and w.wallet_id = s.wallet_id
    and w.organization_id = s.access_org_id`;
const currentOwnerSession = `s.stage = 'active' and s.role = 'owner' and w.status = 'active'
  and s.key_id = $1 and s.expires_at > $2 and s.last_seen_at > $3`;
const liveOwnerSessions = `with live_owner as (
  select s.id as session_id, w.id as workspace_id, w.organization_id, w.wallet_id, s.expires_at
    ${ownerSessionSource} where ${currentOwnerSession}
)`;

function liveSessionParams(context: TenantContext) {
  const now = context.now();
  return [context.workspace.config.keyId, now, now - SESSION_LIMITS.idleMs];
}

const grantsWithLiveOwner = `from public.dual_workspace_mcp_grants g
  join live_owner o on o.session_id = g.session_id and o.workspace_id = g.workspace_id
    and o.organization_id = g.organization_id and o.wallet_id = g.owner_wallet_id
  where g.origin = $4 and g.network = $5 and g.revoked_at is null and g.expires_at > $2`;

type GrantBinding = {
  id: string;
  session_id: string;
  workspace_id: string;
  organization_id: string;
  owner_wallet_id: string;
  scopes: WorkspaceMcpScope[];
  reviewer_receipt_job_id: string | null;
  hosted_review_flow_id: string | null;
};

async function currentGrant(
  context: TenantContext,
  installation: Installation,
  hash: string,
  scope: WorkspaceMcpScope,
  audiencePath: string,
  allowRestrictedHandshake = false,
) {
  const binding = await queryOne<GrantBinding>(
    context.database,
    `${liveOwnerSessions} select g.id, g.session_id, g.workspace_id, g.organization_id, g.owner_wallet_id, g.scopes,
       g.reviewer_receipt_job_id, g.hosted_review_flow_id
       ${grantsWithLiveOwner} and g.token_hash = $6 and g.audience_path = $7`,
    [
      ...liveSessionParams(context),
      installation.origin,
      installation.network,
      hash,
      audiencePath,
    ],
  );
  if (!binding) throw credentialRequired();
  // Restricted grants can complete the transport handshake without
  // inheriting workspace reads or any other role.
  const handshake = allowRestrictedHandshake && scope === "workspace:read";
  const flowScope = binding.scopes.find(isHostedReviewFlowScope);
  if (binding.hosted_review_flow_id || flowScope) {
    if (
      !binding.hosted_review_flow_id || !flowScope || binding.scopes.length !== 1 ||
      binding.reviewer_receipt_job_id || audiencePath !== "/api/mcp/connect" ||
      installation.network !== "sandbox" || currentSignuDocApp() !== "agents"
    ) throw credentialRequired();
    if (flowScope === scope || handshake) return binding;
    throw new TenantError("forbidden", "This connection is limited to its approved paired review.", 403);
  }
  if (binding.reviewer_receipt_job_id || binding.scopes.includes("jobs:receipt")) {
    if (!binding.reviewer_receipt_job_id || binding.scopes.length !== 1 ||
        binding.scopes[0] !== "jobs:receipt")
      throw credentialRequired();
    if (scope === "jobs:receipt" || handshake)
      return binding;
    throw new TenantError("forbidden", "Use the completed review receipt tool for this connection.", 403);
  }
  if (!binding.scopes.includes(scope)) {
    if (installation.network === "sandbox" && audiencePath === "/api/mcp/connect")
      throw new WorkspaceScopeRequired(installation.origin, scope);
    throw new TenantError(
      "forbidden",
      `The owner has not granted ${scope} to this connection.`,
      403,
    );
  }
  return binding;
}

async function workspaceMcpBearerGrant(
  request: Request,
  scope: WorkspaceMcpScope,
  allowRestrictedHandshake = false,
) {
  const installation = workspaceMcpRequestInstallation(request);
  if (
    !installation ||
    !["/api/mcp", "/api/mcp/connect"].includes(new URL(request.url).pathname)
  ) {
    throw new TenantError(
      "forbidden",
      "Use the connector URL for this installation.",
      403,
    );
  }
  const token = /^Bearer (sdoc_mcp_[A-Za-z0-9_-]{43})$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token) throw credentialRequired();
  const context = requireTenantContext();
  const hash = hashOpaqueToken(token);
  const binding = await currentGrant(
    context,
    installation,
    hash,
    scope,
    new URL(request.url).pathname,
    allowRestrictedHandshake,
  );
  return { context, installation, hash, binding };
}

/** Transport handshake checks local grant/session state; each tool additionally proves the live Dual owner. */
export async function preflightWorkspaceMcp(
  request: Request,
  scope: WorkspaceMcpScope = "workspace:read",
) {
  const { binding } = await workspaceMcpBearerGrant(request, scope, true);
  const flowScope = binding.scopes.find(isHostedReviewFlowScope);
  return {
    receiptOnly: Boolean(binding.reviewer_receipt_job_id),
    ...(flowScope ? { flowScope } : {}),
  };
}

export type WorkspaceMcpGrantAuthority = {
  context: TenantContext;
  presence: SenderPresence;
  grant: Installation & {
    id: string;
    audiencePath: string;
    scopes: WorkspaceMcpScope[];
    reviewerReceiptJobId: string | null;
    hostedReviewFlowId: string | null;
  };
};

export async function authorizeWorkspaceMcp(
  request: Request,
  scope: WorkspaceMcpScope,
  options: { connectionIdentity?: boolean } = {},
): Promise<WorkspaceMcpGrantAuthority> {
  if (request.method !== "POST")
    throw new TenantError(
      "forbidden",
      "Use POST for workspace tool calls.",
      403,
    );
  const { context, installation, hash, binding } =
    await workspaceMcpBearerGrant(request, scope);
  if (binding.scopes.includes("jobs:review") && scope === "workspace:read" && !options.connectionIdentity)
    throw new TenantError("forbidden", "Use the assigned reviewer tools for this connection.", 403);
  const session = await loadGrantedSession(
    context.workspace,
    binding.session_id,
  );
  if (
    !session ||
    session.row.workspaceId !== binding.workspace_id ||
    session.row.walletId !== binding.owner_wallet_id ||
    session.row.accessOrgId !== binding.organization_id
  )
    throw credentialRequired();
  const presence = await senderPresenceForGrant(context, session);
  await confirmWorkspaceMcpOwner(context, presence);
  // Revocation, expiry, or logout while checking with Dual stops this call.
  const audiencePath = new URL(request.url).pathname;
  const current = await currentGrant(
    context,
    installation,
    hash,
    scope,
    audiencePath,
  );
  if (current.id !== binding.id || current.session_id !== binding.session_id ||
      current.hosted_review_flow_id !== binding.hosted_review_flow_id)
    throw credentialRequired();
  return {
    context,
    presence,
    grant: {
      ...installation,
      id: binding.id,
      audiencePath,
      scopes: current.scopes,
      reviewerReceiptJobId: current.reviewer_receipt_job_id,
      hostedReviewFlowId: current.hosted_review_flow_id,
    },
  };
}

type HostedJobWorkspace = {
  workspaceId: string;
  organizationId: string;
  ownerWalletId: string;
  origin: string;
};

export async function readHostedJobGrants(
  database: DbExecutor,
  context: TenantContext,
  workspace: HostedJobWorkspace,
  options: { scope: HostedJobScope; grantId?: string; lock?: boolean },
) {
  return queryMany<Pick<WorkspaceGrantSummary, "id" | "name" | "expiresAt">>(
    database,
    `select g.id, g.name, g.expires_at as "expiresAt"
       ${ownerSessionSource}
       join public.dual_workspace_mcp_grants g on g.session_id=s.id and g.workspace_id=w.id
         and g.organization_id=w.organization_id and g.owner_wallet_id=w.wallet_id
       where ${currentOwnerSession} and g.origin=$4 and g.network='sandbox'
         and w.id=$5 and w.organization_id=$6 and w.wallet_id=$7
         and g.revoked_at is null and g.expires_at>$2 and g.audience_path='/api/mcp/connect'
         and cardinality(g.scopes)=2 and g.scopes @> array['workspace:read',$8::text]
         and ($9::uuid is null or g.id=$9)
       order by g.created_at desc, g.id limit 100
       ${options.lock ? "for share of s,w,g" : ""}`,
    [...liveSessionParams(context), workspace.origin, workspace.workspaceId,
      workspace.organizationId, workspace.ownerWalletId, options.scope, options.grantId ?? null],
  );
}

export function readHostedReviewFlowGrants(
  database: DbExecutor,
  context: TenantContext,
  workspace: HostedJobWorkspace,
  flowId: string,
  options: { scope: HostedReviewFlowScope; grantId?: string; lock?: boolean },
) {
  return queryMany<Pick<WorkspaceGrantSummary, "id" | "name" | "expiresAt">>(
    database,
    `select g.id, g.name, g.expires_at as "expiresAt"
       ${ownerSessionSource}
       join public.dual_workspace_mcp_grants g on g.session_id=s.id and g.workspace_id=w.id
         and g.organization_id=w.organization_id and g.owner_wallet_id=w.wallet_id
       where ${currentOwnerSession} and g.origin=$4 and g.network='sandbox'
         and w.id=$5 and w.organization_id=$6 and w.wallet_id=$7
         and g.revoked_at is null and g.expires_at>$2 and g.audience_path='/api/mcp/connect'
         and g.hosted_review_flow_id=$8 and g.scopes=array[$9::text]
         and ($10::uuid is null or g.id=$10)
       ${options.lock ? "for share of s,w,g" : ""}`,
    [...liveSessionParams(context), workspace.origin, workspace.workspaceId,
      workspace.organizationId, workspace.ownerWalletId, flowId, options.scope,
      options.grantId ?? null],
  );
}

type DraftGrant = Pick<WorkspaceGrantSummary, "id" | "name" | "expiresAt">;

export async function readWorkspaceDraftGrants(
  database: DbExecutor,
  context: TenantContext,
  presence: SenderPresence,
  installation: Installation,
  options: {
    grantId?: string;
    audiencePath?: string;
    ownerSessionId?: string;
    lock?: boolean;
  } = {},
) {
  const workspace = presence.workspace;
  const session = liveSessionParams(context);
  if (options.ownerSessionId) {
    const active = await queryOne(
      database,
      `select s.id ${ownerSessionSource}
       where ${currentOwnerSession} and s.id=$4 and w.id=$5 and w.wallet_id=$6 and w.organization_id=$7
       ${options.lock ? "for share of s,w" : ""}`,
      [...session, options.ownerSessionId, workspace.id, workspace.walletId, workspace.organizationId],
    );
    if (!active)
      throw new TenantError("forbidden", "Sign in again as the workspace owner.", 403);
  }
  return queryMany<DraftGrant>(
    database,
    `select g.id, g.name, g.expires_at as "expiresAt"
       ${ownerSessionSource}
       join public.dual_workspace_mcp_grants g on g.session_id=s.id and g.workspace_id=w.id
         and g.organization_id=w.organization_id and g.owner_wallet_id=w.wallet_id
       where ${currentOwnerSession} and g.origin=$4 and g.network=$5
         and w.id=$6 and w.organization_id=$7 and w.wallet_id=$8
         and g.revoked_at is null and g.expires_at > $2 and 'agreements:prepare' = any(g.scopes)
         and (g.audience_path='/api/mcp' or (g.audience_path='/api/mcp/connect' and 'workspace:read' = any(g.scopes)))
         and ($9::uuid is null or g.id=$9)
         and ($10::text is null or g.audience_path=$10)
       order by g.created_at desc, g.id
       ${options.lock ? "for share of s,w,g" : ""}`,
    [...session, installation.origin, installation.network, workspace.id,
      workspace.organizationId, workspace.walletId, options.grantId ?? null, options.audiencePath ?? null],
  );
}

export async function listWorkspaceMcpGrants(
  request: Request,
  context: TenantContext,
  presence: SenderPresence,
) {
  const installation = workspaceMcpOwnerInstallation(
    request,
    context,
    presence,
  );
  await confirmWorkspaceMcpOwner(context, presence);
  return queryMany<WorkspaceGrantSummary>(
    context.database,
    `${liveOwnerSessions} select g.id, g.name, g.scopes, g.expires_at as "expiresAt" ${grantsWithLiveOwner}
      and g.workspace_id = $6 and g.organization_id = $7 and g.owner_wallet_id = $8
      and exists (select 1 from live_owner where session_id = $9 and workspace_id = $6 and wallet_id = $8)
      order by g.created_at desc`,
    [
      ...liveSessionParams(context),
      installation.origin,
      installation.network,
      presence.workspace.id,
      presence.workspace.organizationId,
      presence.workspace.walletId,
      presence.session.row.id,
    ],
  );
}

export async function manageWorkspaceMcpGrant(
  request: Request,
  context: TenantContext,
  presence: SenderPresence,
  body: Record<string, unknown>,
) {
  const installation = workspaceMcpOwnerInstallation(
    request,
    context,
    presence,
  );
  const parsed = grantMutation.safeParse(body);
  if (request.method !== "POST" || !parsed.success) {
    throw new TenantError(
      "invalid_request",
      "Choose a connection name, permissions and expiry for this workspace.",
      400,
    );
  }
  const input = parsed.data;
  const { workspace } = presence;
  if (input.expectedWorkspace !== workspace.id) {
    throw new TenantError(
      "conflict",
      "Your workspace changed. Reload before managing this connection.",
      409,
    );
  }
  await confirmWorkspaceMcpOwner(context, presence);
  const binding = [
    ...liveSessionParams(context),
    installation.origin,
    installation.network,
    workspace.id,
    workspace.organizationId,
    workspace.walletId,
    presence.session.row.id,
    input.id,
  ];

  if (input.action === "create" && input.scopes.some((scope) => !supportedWorkspaceMcpScopes(installation.network, currentSignuDocApp(), "manual").includes(scope))) {
    throw new TenantError("invalid_request", "This permission is unavailable on this installation.", 400);
  }

  if (input.action === "revoke") {
    const removed = await queryOne<{ id: string }>(
      context.database,
      `${liveOwnerSessions} update public.dual_workspace_mcp_grants g set revoked_at = coalesce(g.revoked_at, $2)
       from live_owner o where g.id = $10 and g.origin = $4 and g.network = $5
         and g.workspace_id = $6 and g.organization_id = $7 and g.owner_wallet_id = $8
         and o.session_id = $9 and o.workspace_id = $6 and o.organization_id = $7 and o.wallet_id = $8
       returning g.id`,
      binding,
    );
    if (!removed)
      throw new TenantError(
        "not_found",
        "This connection could not be found in your workspace.",
        404,
      );
    return { revoked: removed.id };
  }
  const token = `sdoc_mcp_${randomBytes(32).toString("base64url")}`;
  const grant = await queryOne<WorkspaceGrantSummary>(
    context.database,
    `${liveOwnerSessions} insert into public.dual_workspace_mcp_grants
       (id, token_hash, session_id, workspace_id, organization_id, owner_wallet_id,
        origin, network, name, scopes, created_at, expires_at)
       select $10, $11, o.session_id, o.workspace_id, o.organization_id, o.wallet_id,
         $4, $5, $12, $13, $2, least(o.expires_at, $2::bigint + $14::bigint)
       from live_owner o where o.session_id = $9 and o.workspace_id = $6 and o.organization_id = $7 and o.wallet_id = $8
       on conflict (id) do nothing returning id, name, scopes, expires_at as "expiresAt"`,
    [
      ...binding,
      hashOpaqueToken(token),
      input.name,
      input.scopes,
      input.minutes * 60_000,
    ],
  );
  if (!grant)
    throw new TenantError(
      "conflict",
      "Refresh the connection list to check this request. A token can be shown only once.",
      409,
    );
  return { grant, token };
}
