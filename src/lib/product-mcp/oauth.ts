import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { z } from "zod";
import { queryMany, queryOne } from "../db/connection.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import { senderPresenceForGrant } from "../dual-tenant/authority.ts";
import {
  requireTenantContext,
  type TenantContext,
} from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { SESSION_LIMITS } from "../dual-workspace/protocol.ts";
import { loadGrantedSession } from "../dual-workspace/session.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { currentSignuDocApp } from "../signudoc-app.ts";
import {
  accessDurations,
  hasConflictingHostedJobScopes,
  isHostedReviewFlowScope,
  supportedWorkspaceMcpScopes,
  workspaceMcpScopes,
  type HostedReviewFlowScope,
  type WorkspaceMcpScope,
} from "./grant-options.ts";
import {
  confirmWorkspaceMcpOwner,
  workspaceMcpInstallation,
  workspaceMcpOwnerInstallation,
} from "./grants.ts";

const RESOURCE_PATH = "/api/mcp/connect";
const REQUEST_MS = 10 * 60_000;
const CODE_MS = 2 * 60_000;
const FLOW_MS = 15 * 60_000;
const HOSTED_REVIEW_CONSENT_PATH = "/api/mcp-oauth/consent/flow";
export class WorkspaceMcpOAuthError extends Error {
  readonly error: string;
  readonly status: number;
  constructor(error: string, message: string, status = 400) {
    super(message);
    this.error = error;
    this.status = status;
  }
}
function invalid(
  message = "Start a new connection from your agent application.",
): never {
  throw new WorkspaceMcpOAuthError("invalid_request", message);
}
function invalidGrant(): never {
  throw new WorkspaceMcpOAuthError(
    "invalid_grant",
    "This authorization code is invalid, expired or already used. Start a new connection.",
  );
}
function installation() {
  const value = workspaceMcpInstallation();
  if (!value)
    throw new TenantError(
      "forbidden",
      "Agent connections are unavailable on this installation.",
      404,
    );
  return value;
}
export function workspaceMcpOAuthMetadata() {
  const { origin, network } = installation();
  return {
    issuer: origin,
    authorization_response_iss_parameter_supported: true,
    authorization_endpoint: origin + "/api/mcp-oauth/authorize",
    token_endpoint: origin + "/api/mcp-oauth/token",
    registration_endpoint: origin + "/api/mcp-oauth/register",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: supportedWorkspaceMcpScopes(network, currentSignuDocApp()),
  };
}
export function assertWorkspaceMcpOAuthEndpoint(
  request: Request,
  path: string,
  allowQuery = false,
) {
  const { origin } = installation();
  const url = new URL(request.url);
  if (
    url.origin !== origin ||
    url.pathname !== path ||
    url.hash ||
    url.username ||
    url.password ||
    (!allowQuery && url.search) ||
    (request.headers.has("host") &&
      request.headers.get("host")?.toLowerCase() !== url.host) ||
    (request.headers.has("origin") &&
      request.headers.get("origin") !== origin) ||
    request.headers.has("authorization")
  )
    invalid("Use this installation's OAuth endpoint.");
}

/** Only native loopback callbacks; no arbitrary web redirects, wildcard ports,
 * fragments, userinfo or URL normalization tricks. The registered bytes persist. */
export function isWorkspaceMcpLoopbackRedirect(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      value.length <= 1024 &&
      url.href === value &&
      url.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
      !!url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search
    );
  } catch {
    return false;
  }
}

// Hosted apps use these exact callbacks. ChatGPT's stable callback requires
// RFC 9207 issuer identification in metadata and every authorization callback.
// This is a redirect allowlist, not verified
// client identity: DCR names remain self-registered. No metadata URL is fetched.
// https://claude.com/docs/connectors/building/authentication#callback-urls
// https://developers.openai.com/plugins/build/auth#protect-callbacks-with-issuer-identification
const flowCallbacks = {
  "jobs:flow-buyer": "https://chatgpt.com/connector_platform_oauth_redirect",
  "jobs:flow-reviewer": "https://claude.ai/api/mcp/auth_callback",
} as const satisfies Record<HostedReviewFlowScope, string>;

// Older ChatGPT connections can retain the Agents Sandbox scope list from
// before paired reviews. Only an explicit paired approval can grant the role.
const cachedChatGptAgentsScopes = [
  "workspace:read",
  "quotes:supply",
  "jobs:review",
  "workspace:operate",
  "jobs:dispatch",
] as const;

export function isWorkspaceMcpOAuthRedirect(value: string): boolean {
  return (
    Object.values(flowCallbacks).some((callback) => callback === value) ||
    isWorkspaceMcpLoopbackRedirect(value)
  );
}

export function requestedHostedReviewFlowScope(
  redirectUri: string,
  scopes: readonly string[],
): HostedReviewFlowScope | null {
  for (const scope of scopes) {
    if (isHostedReviewFlowScope(scope) && flowCallbacks[scope] === redirectUri)
      return scope;
  }
  return null;
}
const registration = z.object({
  client_name: z.string().trim().min(1).max(64).default("Native agent"),
  redirect_uris: z
    .array(z.string().refine(isWorkspaceMcpOAuthRedirect))
    .min(1)
    .max(5),
  token_endpoint_auth_method: z.literal("none").default("none"),
  grant_types: z
    .array(z.enum(["authorization_code", "refresh_token"]))
    .min(1)
    .max(2)
    .refine(
      (values) =>
        values.includes("authorization_code") &&
        new Set(values).size === values.length,
    )
    .default(["authorization_code"]),
  response_types: z.tuple([z.literal("code")]).default(["code"]),
});
export async function registerWorkspaceMcpOAuthClient(body: unknown) {
  const parsed = registration.safeParse(body);
  if (!parsed.success)
    throw new WorkspaceMcpOAuthError(
      "invalid_client_metadata",
      "Register an exact HTTP loopback or supported hosted callback and a public authorization-code client.",
    );
  const context = requireTenantContext();
  const { origin, network } = installation();
  const id = randomUUID();
  const now = context.now();
  const input = parsed.data;
  await context.database.query(
    `insert into public.dual_workspace_mcp_oauth_clients
    (id,name,redirect_uris,origin,network,created_at,expires_at) values ($1,$2,$3,$4,$5,$6,$7)`,
    [
      id,
      input.client_name,
      input.redirect_uris,
      origin,
      network,
      now,
      now + 30 * 24 * 60 * 60_000,
    ],
  );
  return {
    ...input,
    // Clients may ask for refresh during DCR; negotiate only the
    // supported grant. No refresh credential or refresh endpoint is issued.
    grant_types: ["authorization_code"],
    client_id: id,
    client_id_issued_at: Math.floor(now / 1000),
  };
}

type ParsedAuthorization = {
  clientId: string;
  redirectUri: string;
  resource: string;
  scopes: WorkspaceMcpScope[];
  state: string | null;
  challenge: string;
  requestId?: string;
  queryHash: string;
};

function offeredHostedReviewFlowScope(
  network: "sandbox" | "mainnet",
  { redirectUri, scopes }: ParsedAuthorization,
): HostedReviewFlowScope | null {
  if (network !== "sandbox" || currentSignuDocApp() !== "agents") return null;
  if (
    redirectUri === flowCallbacks["jobs:flow-buyer"] &&
    scopes.length === cachedChatGptAgentsScopes.length &&
    cachedChatGptAgentsScopes.every((scope) => scopes.includes(scope))
  )
    return "jobs:flow-buyer";
  return requestedHostedReviewFlowScope(redirectUri, scopes);
}

const authKeys = new Set([
  "response_type",
  "client_id",
  "redirect_uri",
  "resource",
  "scope",
  "state",
  "ui_locales",
  "code_challenge",
  "code_challenge_method",
  "request_id",
]);
const receiptOnlyScope = (scopes: string[]) =>
  scopes.length === 1 && scopes[0] === "jobs:receipt";

export function parseWorkspaceMcpOAuthQuery(
  query: string,
  expectedResource: string,
): ParsedAuthorization {
  if (query.length > 8192) invalid();
  const params = new URLSearchParams(query);
  for (const key of params.keys())
    if (!authKeys.has(key) || params.getAll(key).length !== 1) invalid();
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const resource = params.get("resource") ?? "";
  const challenge = params.get("code_challenge") ?? "";
  const state = params.get("state");
  const locales = params.get("ui_locales");
  const requestId = params.get("request_id") ?? undefined;
  const scope = params.get("scope") ?? "workspace:read";
  const scopes = scope.split(" ");
  if (
    params.get("response_type") !== "code" ||
    !z.uuid().safeParse(clientId).success ||
    !isWorkspaceMcpOAuthRedirect(redirectUri) ||
    resource !== expectedResource ||
    params.get("code_challenge_method") !== "S256" ||
    !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
    (state !== null &&
      (state.length > 1024 || /[\u0000-\u001f\u007f]/.test(state))) ||
    // Some clients send a language preference. Keep it in the request binding
    // without using it to select a different authorization flow.
    (locales !== null &&
      (locales.length > 128 ||
        locales
          .split(" ")
          .some(
            (tag) => !/^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/.test(tag),
          ))) ||
    (requestId !== undefined && !z.uuid().safeParse(requestId).success)
  )
    invalid();
  if (
    (!scopes.includes("workspace:read") &&
      !receiptOnlyScope(scopes) &&
      !(scopes.every(isHostedReviewFlowScope) &&
        requestedHostedReviewFlowScope(redirectUri, scopes))) ||
    new Set(scopes).size !== scopes.length ||
    scopes.some((scope) => !workspaceMcpScopes.includes(scope as WorkspaceMcpScope))
  )
    throw new WorkspaceMcpOAuthError(
      "invalid_scope",
      "Request supported permissions with workspace:read, receipt access, or the hosted app’s review role.",
    );
  params.delete("request_id");
  params.sort();
  return {
    clientId,
    redirectUri,
    resource,
    scopes: scopes as WorkspaceMcpScope[],
    state,
    challenge,
    requestId,
    queryHash: hashOpaqueToken(params.toString()),
  };
}
async function checkedClient(
  context: TenantContext,
  input: ParsedAuthorization,
) {
  const { origin, network } = installation();
  const client = await queryOne<{ name: string }>(
    context.database,
    `select name from public.dual_workspace_mcp_oauth_clients where id=$1 and origin=$2 and network=$3
      and $4 = any(redirect_uris) and revoked_at is null and expires_at > $5`,
    [input.clientId, origin, network, input.redirectUri, context.now()],
  );
  if (!client)
    throw new WorkspaceMcpOAuthError(
      "invalid_client",
      "This client or redirect is not registered on this installation.",
    );
  return client;
}
export async function beginWorkspaceMcpOAuth(query: string) {
  const { origin, network } = installation();
  const context = requireTenantContext();
  const input = parseWorkspaceMcpOAuthQuery(query, origin + RESOURCE_PATH);
  if (input.requestId) invalid();
  assertInstallationScopes(network, input.scopes);
  await checkedClient(context, input);
  const requestId = randomUUID();
  const now = context.now();
  await context.database.query(
    `insert into public.dual_workspace_mcp_oauth_requests
    (id,client_id,query_hash,origin,network,redirect_uri,resource,scopes,challenge,created_at,expires_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      requestId,
      input.clientId,
      input.queryHash,
      origin,
      network,
      input.redirectUri,
      input.resource,
      input.scopes,
      input.challenge,
      now,
      now + REQUEST_MS,
    ],
  );
  const params = new URLSearchParams(query);
  params.set("request_id", requestId);
  return origin + "/workspace/agent-consent?" + params.toString();
}
/** Server-side page read. Never accept a client-supplied label as verified identity.
 * The client name is self-registered and must be labelled accordingly in the UI. */
export async function readWorkspaceMcpOAuthRequest(query: string) {
  const { origin, network } = installation();
  const context = requireTenantContext();
  const input = parseWorkspaceMcpOAuthQuery(query, origin + RESOURCE_PATH);
  if (!input.requestId) invalid();
  assertInstallationScopes(network, input.scopes);
  const client = await checkedClient(context, input);
  const row = await queryOne<{ id: string }>(
    context.database,
    `select id from public.dual_workspace_mcp_oauth_requests where id=$1 and query_hash=$2
      and client_id=$3 and origin=$4 and network=$5
      and ((expires_at>$6 and decided_at is null) or
        (hosted_review_flow_id is not null and code_expires_at>$6 and consumed_at is null))`,
    [
      input.requestId,
      input.queryHash,
      input.clientId,
      origin,
      network,
      context.now(),
    ],
  );
  if (!row)
    invalid(
      "This connection request has expired or was already decided. Start again in your agent.",
    );
  return {
    requestId: input.requestId,
    clientId: input.clientId,
    clientName: client.name,
    redirectUri: input.redirectUri,
    resource: input.resource,
    scopes: input.scopes,
    state: input.state,
    hostedReviewFlowScope: offeredHostedReviewFlowScope(network, input),
  };
}

function assertInstallationScopes(
  network: "sandbox" | "mainnet",
  scopes: WorkspaceMcpScope[],
) {
  const available = supportedWorkspaceMcpScopes(network, currentSignuDocApp());
  if (scopes.some((scope) => !available.includes(scope)))
    throw new WorkspaceMcpOAuthError(
      "invalid_scope",
      "This permission is unavailable on this installation.",
    );
}
const consent = z.strictObject({
  query: z.string().max(8192),
  expectedWorkspace: z.string().min(1).max(200),
  approve: z.boolean(),
  minutes: z.literal(accessDurations),
  scopes: z.array(z.enum(workspaceMcpScopes)).min(1).max(workspaceMcpScopes.length).optional(),
  reviewerReceiptJobId: z.uuid().optional(),
});

const completedReviewerReceipts = `
  from public.hosted_agent_review_assignments a
  join public.private_agent_jobs j on j.job_id=a.job_id
  join public.dual_workspaces w on w.id=j.workspace_id and w.status='active'
  join public.private_agent_job_events decision
    on decision.job_id=j.job_id and decision.version=j.version
    and decision.kind='accept_delivery' and decision.actor='buyer'
    and decision.body->>'organizationId'=w.organization_id
    and decision.body->>'ownerWalletId'=w.wallet_id
  join public.dual_agent_pilot_jobs journal
    on journal.workspace_id=w.id and journal.organization_id=w.organization_id
    and lower(journal.owner_address)=lower(w.wallet_address)
    and journal.run_id=j.job_id::text and journal.catalogue_job_id='workflow-review'
    and journal.input->>'deliverySha256'=decision.body->>'sha256'
  where j.status='accepted' and not j.workflow_review_revoked
    and j.hosted_reviewer_key=j.seller_key
    and decision.body->>'deliveryId'=j.latest_delivery_id::text
    and journal.receipt->>'actionId'=journal.action_id
    and journal.receipt->>'templateId'=journal.template_id`;

/** Consent choices for a verified owner session on the Agents Sandbox page. */
export function listReviewerReceiptChoices(workspaceId: string) {
  const context = requireTenantContext();
  return queryMany<{ jobId: string; title: string }>(
    context.database,
    `select j.job_id as "jobId", j.brief->>'title' as title
      ${completedReviewerReceipts} and w.id=$1
      order by j.updated_at desc, j.job_id limit 100`,
    [workspaceId],
  );
}

// Shared binding is deliberately evaluated again in the final SQL statement,
// after the live Dual owner check, so logout/expiry cannot race code or grant issuance.
const liveOwner = `with live_owner as (
  select s.id as session_id, w.id as workspace_id, w.organization_id, w.wallet_id, s.expires_at
    from public.dual_workspace_sessions s
    join public.dual_workspaces w on w.id=s.workspace_id and w.wallet_id=s.wallet_id and w.organization_id=s.access_org_id
    where s.stage='active' and s.role='owner' and w.status='active'
      and s.key_id=$1 and s.expires_at>$2 and s.last_seen_at>$3
)`;
function liveParams(context: TenantContext) {
  const now = context.now();
  return [context.workspace.config.keyId, now, now - SESSION_LIMITS.idleMs];
}
export async function consentWorkspaceMcpOAuth(
  request: Request,
  context: TenantContext,
  presence: SenderPresence,
  body: Record<string, unknown>,
) {
  if (request.method !== "POST") invalid("Use POST for a consent decision.");
  const install = workspaceMcpOwnerInstallation(
    request,
    context,
    presence,
    "/api/mcp-oauth/consent",
  );
  const parsed = consent.safeParse(body);
  if (!parsed.success) invalid();
  const input = parsed.data;
  if (input.expectedWorkspace !== presence.workspace.id)
    throw new TenantError(
      "conflict",
      "Your workspace changed. Reload this request.",
      409,
    );
  const auth = parseWorkspaceMcpOAuthQuery(
    input.query,
    install.origin + RESOURCE_PATH,
  );
  await readWorkspaceMcpOAuthRequest(input.query);
  const scopes = input.scopes ?? (receiptOnlyScope(auth.scopes) ? auth.scopes : ["workspace:read"]);
  if (
    (!scopes.includes("workspace:read") && !receiptOnlyScope(scopes)) ||
    new Set(scopes).size !== scopes.length ||
    scopes.some((scope) => !auth.scopes.includes(scope))
  )
    throw new WorkspaceMcpOAuthError(
      "invalid_scope",
      "Approve only permissions requested by this client.",
    );
  if (scopes.some(isHostedReviewFlowScope))
    throw new WorkspaceMcpOAuthError(
      "invalid_scope",
      "Approve both apps together to start a paired review.",
    );
  if (input.approve && hasConflictingHostedJobScopes(scopes))
    throw new WorkspaceMcpOAuthError(
      "invalid_scope",
      "Approve one job role separately from any other permissions.",
    );
  const receiptJob = input.approve && scopes.includes("jobs:receipt");
  if (input.approve && receiptJob !== Boolean(input.reviewerReceiptJobId))
    invalid("Choose exactly one completed review for receipt access.");
  const grantedScopes = receiptJob ? ["jobs:receipt"] : scopes;
  await confirmWorkspaceMcpOwner(context, presence);
  const code = randomBytes(32).toString("base64url");
  const result = await queryOne<{ id: string }>(
    context.database,
    `${liveOwner}
    update public.dual_workspace_mcp_oauth_requests r set decided_at=$2, scopes=$13,
      code_hash=case when $12 then $14 else null end,
      code_expires_at=case when $12 then least(r.expires_at,$2::bigint+$15::bigint) else null end,
      session_id=o.session_id,workspace_id=o.workspace_id,owner_wallet_id=o.wallet_id,organization_id=o.organization_id,
      grant_expires_at=least(o.expires_at,$2::bigint+$16::bigint),
      reviewer_receipt_job_id=$17
    from live_owner o, public.dual_workspace_mcp_oauth_clients c
    where r.id=$4 and r.query_hash=$5 and r.origin=$6 and r.network=$7
      and r.decided_at is null and r.expires_at>$2 and r.session_id is null
      and o.session_id=$8 and o.workspace_id=$9 and o.wallet_id=$10 and o.organization_id=$11
      and c.id=r.client_id and c.origin=r.origin and c.network=r.network and c.revoked_at is null and c.expires_at>$2
      and ($17::uuid is null or exists (
        select 1 ${completedReviewerReceipts}
        and j.job_id=$17 and w.id=o.workspace_id and w.wallet_id=o.wallet_id and w.organization_id=o.organization_id
      ))
    returning r.id`,
    [
      ...liveParams(context),
      auth.requestId,
      auth.queryHash,
      install.origin,
      install.network,
      presence.session.row.id,
      presence.workspace.id,
      presence.workspace.walletId,
      presence.workspace.organizationId,
      input.approve,
      grantedScopes,
      hashOpaqueToken(code),
      CODE_MS,
      input.minutes * 60_000,
      receiptJob ? input.reviewerReceiptJobId : null,
    ],
  );
  if (!result)
    invalid(
      "This connection request has expired or was already decided. Start again in your agent.",
    );
  return {
    redirectUrl: authorizationRedirect(auth, install.origin, input.approve ? code : null),
    scopes: input.approve ? grantedScopes : [],
  };
}

function authorizationRedirect(
  auth: ParsedAuthorization,
  origin: string,
  code: string | null,
) {
  const redirect = new URL(auth.redirectUri);
  redirect.searchParams.set("iss", origin);
  if (auth.state !== null) redirect.searchParams.set("state", auth.state);
  redirect.searchParams.set(code ? "code" : "error", code ?? "access_denied");
  return redirect.href;
}

const flowRequestInput = {
  query: z.string().max(8192),
  expectedWorkspace: z.string().min(1).max(200),
};
const flowInput = z.discriminatedUnion("action", [
  z.strictObject({ ...flowRequestInput, action: z.literal("stage") }),
  z.strictObject({ ...flowRequestInput, action: z.literal("status") }),
  z.strictObject({ ...flowRequestInput, action: z.literal("cancel") }),
  z.strictObject({
    ...flowRequestInput,
    action: z.literal("approve"),
    counterpartRequestId: z.uuid(),
  }),
]);

type PreparedCounterpart = { requestId: string; createdAt: number };
export type HostedReviewConsentStatus =
  | { status: "unprepared" }
  | { status: "prepared"; counterparts: PreparedCounterpart[] }
  | { status: "approved"; redirectUrl: string }
  | { status: "cancelled"; redirectUrl: string };

const flowOwner = `${liveOwner}, owner as (
  select * from live_owner where session_id=$6 and workspace_id=$7 and wallet_id=$8 and organization_id=$9
), target as (
  select $10::uuid as id, $11::text as query_hash, $12::text as scope, $13::text[] as requested_scopes
)`;
const currentFlowRequest = `r.id=t.id and r.query_hash=t.query_hash`;
const eligibleFlowClient = `r.origin=$4 and r.network=$5 and r.resource=$4 || '${RESOURCE_PATH}'
  and c.id=r.client_id and c.origin=r.origin and c.network=r.network
  and r.redirect_uri=any(c.redirect_uris) and c.revoked_at is null and c.expires_at>$2`;
const preparedByOwner = `r.session_id=o.session_id and r.workspace_id=o.workspace_id
  and r.owner_wallet_id=o.wallet_id and r.organization_id=o.organization_id`;
const matchingFlowRequestScopes = `(
  (r.session_id is null and r.scopes=t.requested_scopes)
  or (${preparedByOwner} and r.scopes=array[t.scope])
)`;
const undecidedFlowRequest = `r.decided_at is null and r.expires_at>$2`;

function pairedAuthorizationCode(
  context: TenantContext,
  sessionId: string,
  requestId: string,
  flowId: string,
) {
  // Recreate the same opaque code on reload or a lost response. Only its
  // digest is stored, just like an ordinary authorization code.
  const key = hkdfSync(
    "sha256",
    context.key.key,
    "signudoc-workspace-mcp",
    "paired-authorization-code/v1",
    32,
  );
  return createHmac("sha256", Buffer.from(key))
    .update(JSON.stringify([sessionId, requestId, flowId]))
    .digest("base64url");
}

/** Staging binds a request to the owner who opened it and creates no grant.
 * Both staged requests are locked and decided together on the approval click. */
export async function hostedReviewConsent(
  request: Request,
  context: TenantContext,
  presence: SenderPresence,
  body: Record<string, unknown>,
): Promise<HostedReviewConsentStatus> {
  if (request.method !== "POST") invalid("Use POST for paired review consent.");
  const install = workspaceMcpOwnerInstallation(
    request,
    context,
    presence,
    HOSTED_REVIEW_CONSENT_PATH,
  );
  const parsed = flowInput.safeParse(body);
  if (!parsed.success) invalid();
  const input = parsed.data;
  if (input.expectedWorkspace !== presence.workspace.id)
    throw new TenantError(
      "conflict",
      "Your workspace changed. Reload this request.",
      409,
    );

  const auth = parseWorkspaceMcpOAuthQuery(
    input.query,
    install.origin + RESOURCE_PATH,
  );
  assertInstallationScopes(install.network, auth.scopes);
  const scope = offeredHostedReviewFlowScope(install.network, auth);
  const requestId = auth.requestId ?? invalid();
  if (!scope)
    invalid(
      "Start this connection from ChatGPT or Claude with its paired review permission.",
    );
  const otherScope =
    scope === "jobs:flow-buyer" ? "jobs:flow-reviewer" : "jobs:flow-buyer";
  const sessionId = presence.session.row.id;
  const currentParams = () => [
    ...liveParams(context),
    install.origin,
    install.network,
    sessionId,
    presence.workspace.id,
    presence.workspace.walletId,
    presence.workspace.organizationId,
    requestId,
    auth.queryHash,
    scope,
    auth.scopes,
  ];
  const unavailable = () =>
    invalid(
      "This connection request is unavailable or has expired. Start again in your app.",
    );

  async function status(): Promise<HostedReviewConsentStatus> {
    const own = await queryOne<{
      client_id: string;
      session_id: string | null;
      hosted_review_flow_id: string | null;
      code_hash: string | null;
    }>(
      context.database,
      `${flowOwner}
      select r.client_id,r.session_id,r.hosted_review_flow_id,r.code_hash
      from public.dual_workspace_mcp_oauth_requests r, public.dual_workspace_mcp_oauth_clients c, owner o, target t
      where ${currentFlowRequest} and ${eligibleFlowClient} and ${matchingFlowRequestScopes}
        and ((${undecidedFlowRequest}) or (
          r.hosted_review_flow_id is not null and r.consumed_at is null and r.code_expires_at>$2 and r.grant_expires_at>$2
        ))`,
      currentParams(),
    );
    if (!own) return unavailable();
    if (own.hosted_review_flow_id) {
      const code = pairedAuthorizationCode(
        context,
        sessionId,
        requestId,
        own.hosted_review_flow_id,
      );
      if (hashOpaqueToken(code) !== own.code_hash) return unavailable();
      return {
        status: "approved",
        redirectUrl: authorizationRedirect(auth, install.origin, code),
      };
    }
    if (!own.session_id) return { status: "unprepared" };
    const counterparts = await queryMany<PreparedCounterpart>(
      context.database,
      `${flowOwner}
      select r.id as "requestId",r.created_at as "createdAt"
      from public.dual_workspace_mcp_oauth_requests r, public.dual_workspace_mcp_oauth_clients c, owner o, target t
      where r.id<>t.id and r.client_id<>$14 and ${eligibleFlowClient}
        and ${preparedByOwner} and ${undecidedFlowRequest} and r.hosted_review_flow_id is null
        and r.scopes=array[$15]::text[] and r.redirect_uri=$16
      order by r.created_at desc,r.id limit 10`,
      [
        ...currentParams(),
        own.client_id,
        otherScope,
        flowCallbacks[otherScope],
      ],
    );
    return { status: "prepared", counterparts };
  }

  if (input.action === "status") return status();

  if (input.action === "stage" || input.action === "cancel") {
    const cancel = input.action === "cancel";
    const changed = await queryOne<{ id: string }>(
      context.database,
      `${flowOwner}
      update public.dual_workspace_mcp_oauth_requests r
      set session_id=o.session_id, workspace_id=o.workspace_id, owner_wallet_id=o.wallet_id, organization_id=o.organization_id,
        scopes=array[t.scope], decided_at=case when $14 then $2::bigint else null end
      from public.dual_workspace_mcp_oauth_clients c, owner o, target t
      where ${currentFlowRequest} and ${eligibleFlowClient} and ${undecidedFlowRequest}
        and ${matchingFlowRequestScopes}
        and r.hosted_review_flow_id is null
      returning r.id`,
      [...currentParams(), cancel],
    );
    if (cancel && changed)
      return {
        status: "cancelled",
        redirectUrl: authorizationRedirect(auth, install.origin, null),
      };
    return status();
  }

  const before = await status();
  if (before.status === "approved") return before;
  if (before.status !== "prepared" || requestId === input.counterpartRequestId)
    return unavailable();
  await confirmWorkspaceMcpOwner(context, presence);

  const flowId = randomUUID();
  const otherId = input.counterpartRequestId;
  await context.database.query(
    `${flowOwner}, ready as materialized (
      select r.id,r.client_id from public.dual_workspace_mcp_oauth_requests r,
        public.dual_workspace_mcp_oauth_clients c, owner o, target t
      where ${eligibleFlowClient} and ${preparedByOwner} and ${undecidedFlowRequest}
        and r.hosted_review_flow_id is null and (
          (${currentFlowRequest} and r.scopes=array[t.scope]) or
          (r.id=$14 and r.scopes=array[$15]::text[] and r.redirect_uri=$16)
        )
      order by r.id for update of r for share of c
    ), pair as (
      select own.id as own_id, peer.id as peer_id
      from target t join ready own on own.id=t.id join ready peer on peer.id=$14
      where own.client_id<>peer.client_id
    )
    update public.dual_workspace_mcp_oauth_requests r set decided_at=$2, hosted_review_flow_id=$17,
      code_hash=case when r.id=p.own_id then $18 else $19 end,
      code_expires_at=least(o.expires_at,$2::bigint+$20::bigint),
      grant_expires_at=least(o.expires_at,$2::bigint+$21::bigint)
    from pair p, owner o where r.id in (p.own_id,p.peer_id)`,
    [
      ...currentParams(),
      otherId,
      otherScope,
      flowCallbacks[otherScope],
      flowId,
      hashOpaqueToken(
        pairedAuthorizationCode(context, sessionId, requestId, flowId),
      ),
      hashOpaqueToken(
        pairedAuthorizationCode(context, sessionId, otherId, flowId),
      ),
      CODE_MS,
      FLOW_MS,
    ],
  );
  const after = await status();
  if (after.status !== "approved") return unavailable();
  return after;
}

const tokenRequest = z.strictObject({
  grant_type: z.literal("authorization_code"),
  client_id: z.uuid(),
  redirect_uri: z.string(),
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  resource: z.string(),
});
export async function redeemWorkspaceMcpOAuth(params: URLSearchParams) {
  for (const key of params.keys())
    if (params.getAll(key).length !== 1) invalid();
  const parsed = tokenRequest.safeParse(Object.fromEntries(params));
  if (!parsed.success) invalid();
  const input = parsed.data;
  const { origin, network } = installation();
  if (
    input.resource !== origin + RESOURCE_PATH ||
    !isWorkspaceMcpOAuthRedirect(input.redirect_uri)
  )
    invalidGrant();
  const context = requireTenantContext();
  const challenge = createHash("sha256")
    .update(input.code_verifier, "ascii")
    .digest("base64url");
  const binding = await queryOne<{
    session_id: string;
    workspace_id: string;
    owner_wallet_id: string;
    organization_id: string;
    scopes: WorkspaceMcpScope[];
    reviewer_receipt_job_id: string | null;
    hosted_review_flow_id: string | null;
  }>(
    context.database,
    `select r.session_id,r.workspace_id,r.owner_wallet_id,r.organization_id,r.scopes,r.reviewer_receipt_job_id,r.hosted_review_flow_id
      from public.dual_workspace_mcp_oauth_requests r
      join public.dual_workspace_mcp_oauth_clients c on c.id=r.client_id and c.origin=r.origin and c.network=r.network
      where r.code_hash=$1 and r.client_id=$2 and r.redirect_uri=$3 and r.resource=$4 and r.challenge=$5
      and r.origin=$6 and r.network=$7 and r.code_expires_at>$8 and r.grant_expires_at>$8
      and r.consumed_at is null and c.revoked_at is null and c.expires_at>$8 and r.redirect_uri=any(c.redirect_uris)`,
    [
      hashOpaqueToken(input.code),
      input.client_id,
      input.redirect_uri,
      input.resource,
      challenge,
      origin,
      network,
      context.now(),
    ],
  );
  if (!binding) invalidGrant();
  assertInstallationScopes(network, binding.scopes);
  if (binding.scopes.includes("jobs:receipt") !== Boolean(binding.reviewer_receipt_job_id))
    invalidGrant();
  const flowScope = requestedHostedReviewFlowScope(input.redirect_uri, binding.scopes);
  if (binding.scopes.some(isHostedReviewFlowScope) || binding.hosted_review_flow_id) {
    if (!binding.hosted_review_flow_id || binding.scopes.length !== 1 || !flowScope)
      invalidGrant();
  }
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
    invalidGrant();
  const presence = await senderPresenceForGrant(context, session);
  await confirmWorkspaceMcpOwner(context, presence);
  const token = `sdoc_mcp_${randomBytes(32).toString("base64url")}`;
  const grantId = randomUUID();
  // Concurrent exchanges serialize on the UPDATE; only the winning statement
  // can INSERT. Any insertion failure rolls back code consumption as well.
  const granted = await queryOne<{
    expires_at: number;
    scopes: WorkspaceMcpScope[];
  }>(
    context.database,
    `${liveOwner}, redeemed as (
    update public.dual_workspace_mcp_oauth_requests r set consumed_at=$2
    from live_owner o, public.dual_workspace_mcp_oauth_clients c
    where r.code_hash=$4 and r.client_id=$5 and r.redirect_uri=$6 and r.resource=$7 and r.challenge=$8
      and r.origin=$9 and r.network=$10 and r.code_expires_at>$2 and r.grant_expires_at>$2 and r.consumed_at is null
      and o.session_id=r.session_id and o.workspace_id=r.workspace_id and o.wallet_id=r.owner_wallet_id and o.organization_id=r.organization_id
      and c.id=r.client_id and c.origin=r.origin and c.network=r.network and c.revoked_at is null
      and c.expires_at>$2 and r.redirect_uri=any(c.redirect_uris)
      and r.hosted_review_flow_id is not distinct from $13::uuid and r.scopes=$14::text[]
      and (r.reviewer_receipt_job_id is null or exists (
        select 1 ${completedReviewerReceipts}
        and j.job_id=r.reviewer_receipt_job_id and w.id=o.workspace_id
        and w.wallet_id=o.wallet_id and w.organization_id=o.organization_id
      ))
    returning r.*,c.name as client_name,o.expires_at as session_expires_at
  ) insert into public.dual_workspace_mcp_grants
    (id,token_hash,session_id,workspace_id,organization_id,owner_wallet_id,origin,network,name,scopes,created_at,expires_at,audience_path,reviewer_receipt_job_id,hosted_review_flow_id)
    select $11,$12,r.session_id,r.workspace_id,r.organization_id,r.owner_wallet_id,r.origin,r.network,
      r.client_name,r.scopes,$2,least(r.grant_expires_at,r.session_expires_at),'/api/mcp/connect',r.reviewer_receipt_job_id,r.hosted_review_flow_id from redeemed r
    returning expires_at,scopes`,
    [
      ...liveParams(context),
      hashOpaqueToken(input.code),
      input.client_id,
      input.redirect_uri,
      input.resource,
      challenge,
      origin,
      network,
      grantId,
      hashOpaqueToken(token),
      binding.hosted_review_flow_id,
      binding.scopes,
    ],
  );
  if (!granted) invalidGrant();
  return {
    access_token: token,
    token_type: "Bearer",
    expires_in: Math.max(
      0,
      Math.floor((granted.expires_at - context.now()) / 1000),
    ),
    scope: granted.scopes.join(" "),
  };
}
