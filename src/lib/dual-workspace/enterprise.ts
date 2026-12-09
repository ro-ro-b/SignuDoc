import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { BoundWorkspace } from "./console.ts";
import { openJson, sealJson } from "./crypto.ts";
import {
  providerSettings,
  required,
  subjectActive,
  subjectSchema,
  unavailable,
  verifyCode,
} from "./enterprise-provider.ts";
import type { LoadedSession, WorkspaceContext } from "./session.ts";

export const wallet = z.string().regex(/^[0-9a-f]{24}$/);
export const policySchema = z.strictObject({
  version: z.literal(1),
  revision: z.uuid(),
  issuer: z.string(),
  clientId: z.string(),
  organizationId: wallet,
  owner: wallet,
  bindings: z
    .array(z.strictObject({ walletId: wallet, subject: subjectSchema }))
    .max(100),
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
export function storedPolicy(workspace: BoundWorkspace) {
  const p = policySchema.safeParse(workspace.enterprisePolicy);
  if (
    !p.success ||
    p.data.organizationId !== workspace.organizationId ||
    p.data.owner !== workspace.walletId
  )
    throw unavailable();
  return p.data;
}
export function policyFor(workspace: BoundWorkspace) {
  const policy = storedPolicy(workspace);
  const provider = providerSettings(workspace.organizationId);
  if (
    policy.issuer !== provider.issuer ||
    policy.clientId !== provider.clientId
  )
    throw unavailable();
  return { policy, provider };
}
function binding(workspace: BoundWorkspace, session: LoadedSession) {
  const { policy, provider } = policyFor(workspace);
  if (
    session.row.stage !== "active" ||
    session.row.role !== "member" ||
    session.row.workspaceId !== workspace.id ||
    session.row.accessOrgId !== workspace.organizationId ||
    !session.row.walletId
  )
    throw required();
  const matches = policy.bindings.filter(
    (b) => b.walletId === session.row.walletId,
  );
  if (matches.length !== 1)
    throw required(
      "Ask your workspace owner to assign an enterprise account to your Dual membership.",
    );
  return { policy, provider, ...matches[0]! };
}

async function liveSubject(
  context: WorkspaceContext,
  workspace: BoundWorkspace,
  b: ReturnType<typeof binding>,
) {
  if (
    await subjectActive(
      b.provider,
      b.subject,
      context.now(),
      context.enterpriseFetch ?? fetch,
    )
  )
    return;
  await context.database.query(
    "delete from dual_enterprise_sessions where workspace_id=$1 and revision=$2 and subject=$3",
    [workspace.id, b.policy.revision, b.subject],
  );
  throw required(
    "Your enterprise account is unavailable. Contact your workspace owner.",
  );
}

export async function guardEnterpriseMember(
  context: WorkspaceContext,
  workspace: BoundWorkspace,
  session: LoadedSession,
) {
  if (workspace.enterprisePolicy == null || session.row.role !== "member")
    return;
  const b = binding(workspace, session);
  const currentProof = () =>
    context.database.query(
      `select 1 from dual_enterprise_sessions s join dual_workspaces w on w.id=s.workspace_id
    where s.session_id=$1 and w.id=$2 and s.revision=$3 and w.enterprise_policy->>'revision'=$3::text and s.wallet_id=$4 and s.subject=$5 and s.verified and s.expires_at>$6`,
      [
        session.row.id,
        workspace.id,
        b.policy.revision,
        b.walletId,
        b.subject,
        context.now(),
      ],
    );
  if ((await currentProof()).rowCount !== 1) throw required();
  await liveSubject(context, workspace, b);
  // The proof can expire or be revoked while waiting for the provider.
  if ((await currentProof()).rowCount !== 1) throw required();
}

export async function startEnterprise(
  context: WorkspaceContext,
  workspace: BoundWorkspace,
  session: LoadedSession,
) {
  const b = binding(workspace, session);
  await liveSubject(context, workspace, b);
  const state = secret(),
    nonce = secret(),
    verifier = secret();
  const sealed = sealJson(
    context.config.key,
    verifier,
    session.row.id,
    "enterprise-pkce",
  );
  const result = await context.database.query(
    `insert into dual_enterprise_sessions(session_id,workspace_id,revision,wallet_id,subject,state_hash,nonce,verifier,expires_at)
    select $1,w.id,$3::uuid,$4,$5,$6,$7,$8,$9 from dual_workspaces w where w.id=$2 and w.enterprise_policy->>'revision'=$3::text
    on conflict(session_id) do update set workspace_id=excluded.workspace_id,revision=excluded.revision,wallet_id=excluded.wallet_id,subject=excluded.subject,state_hash=excluded.state_hash,nonce=excluded.nonce,verifier=excluded.verifier,expires_at=excluded.expires_at,verified=false`,
    [
      session.row.id,
      workspace.id,
      b.policy.revision,
      b.walletId,
      b.subject,
      sha(state),
      nonce,
      sealed.toString("base64"),
      context.now() + 300000,
    ],
  );
  if (result.rowCount !== 1) throw required();
  const url = new URL("authorize", b.provider.issuer);
  url.search = new URLSearchParams({
    client_id: b.provider.clientId,
    redirect_uri: b.provider.callback,
    response_type: "code",
    scope: "openid",
    state,
    nonce,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    prompt: "login",
  }).toString();
  return url.toString();
}

export async function finishEnterprise(
  context: WorkspaceContext,
  workspace: BoundWorkspace,
  session: LoadedSession,
  params: URLSearchParams,
) {
  const b = binding(workspace, session);
  const state = params.get("state") ?? "",
    code = params.get("code") ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(state) || params.getAll("state").length !== 1)
    throw required();
  // Consume the state before making any provider call. Keep the challenge row
  // so another tab's newer attempt cannot be overwritten by a late callback.
  const claimed = await context.database.query<{
    nonce: string;
    verifier: string;
  }>(
    `update dual_enterprise_sessions set state_hash=null where session_id=$1 and workspace_id=$2 and wallet_id=$3 and subject=$4 and revision=$5 and state_hash=$6 and expires_at>$7 and not verified returning nonce,verifier`,
    [
      session.row.id,
      workspace.id,
      b.walletId,
      b.subject,
      b.policy.revision,
      sha(state),
      context.now(),
    ],
  );
  const old = claimed.rows[0];
  if (
    !old ||
    params.has("error") ||
    params.getAll("code").length !== 1 ||
    !code ||
    code.length > 4096 ||
    params.getAll("iss").length > 1 ||
    (params.has("iss") && params.get("iss") !== b.provider.issuer)
  )
    throw required();
  const verifier = openJson(
    context.config.key,
    Buffer.from(old.verifier, "base64"),
    session.row.id,
    "enterprise-pkce",
  );
  if (typeof verifier !== "string") throw required();
  await verifyCode(
    b.provider,
    code,
    verifier,
    old.nonce,
    b.subject,
    context.now(),
    context.enterpriseFetch ?? fetch,
  );
  await liveSubject(context, workspace, b);
  const done = await context.database.query(
    `update dual_enterprise_sessions s set verified=true,verifier=null,nonce=null,expires_at=$6
    from dual_workspaces w where w.id=s.workspace_id and w.enterprise_policy->>'revision'=$3::text and s.session_id=$1 and s.workspace_id=$2 and s.revision=$3::uuid and s.nonce=$4 and s.state_hash is null and not s.verified and s.expires_at>$5`,
    [
      session.row.id,
      workspace.id,
      b.policy.revision,
      old.nonce,
      context.now(),
      Math.min(session.row.expiresAt, context.now() + 8 * 3600000),
    ],
  );
  if (done.rowCount !== 1) throw required();
}
