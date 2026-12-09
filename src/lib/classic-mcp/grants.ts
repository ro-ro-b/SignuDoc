import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  getDb,
  queryMany,
  queryOne,
  type DbExecutor,
} from "../db/connection.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { checkSession } from "../session-controls.ts";
import { readStoredSettings, resolveSettings } from "../settings.ts";
import { needsTwoFactorSetup } from "../sign-in-security.ts";
import { trustedClassicMcpOrigin } from "./installation.ts";

export const classicScopes = [
  "classic:read",
  "classic:prepare",
  "classic:send",
] as const;
export type ClassicScope = (typeof classicScopes)[number];
export type ClassicGrantSummary = {
  id: string;
  name: string;
  scopes: ClassicScope[];
  expiresAt: number;
};
export type ClassicSender = { id: string; email: string; name: string };
export class ClassicMcpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
const unauthorized = () =>
  new ClassicMcpError(
    "Use a current sender-account token from Settings → Agent access.",
    401,
  );
type SessionBinding = { id: string; userId: string };
type LocalSession = ClassicSender & {
  createdAt: Date;
  lastActiveAt: number | null;
  twoFactorEnabled: boolean;
  expiresAt: Date;
};
const eligible = `from public.session s join public."user" u on u.id=s."userId"
  where s.id=$1 and u.id=$2 and u."emailVerified"=true and s."expiresAt">clock_timestamp()`;

/** Check the issuing session against current installation policy without extending its idle lifetime. */
async function liveSender(binding: SessionBinding, database: DbExecutor) {
  const session = await queryOne<LocalSession>(
    database,
    `select u.id,u.name,u.email,u."twoFactorEnabled",s."createdAt",s."expiresAt",s.last_active_at as "lastActiveAt" ${eligible}`,
    [binding.id, binding.userId],
  );
  if (!session) throw unauthorized();
  const settings = resolveSettings(await readStoredSettings(database));
  if (
    !checkSession(session, settings, Math.floor(Date.now() / 1000)).ok ||
    (await needsTwoFactorSetup(settings, session, { database }))
  )
    throw unauthorized();
  return session;
}

export async function authorizeClassicMcp(
  request: Request,
  scope: ClassicScope,
): Promise<ClassicSender> {
  const installation = trustedClassicMcpOrigin(request);
  const token = /^Bearer (sdoc_classic_[A-Za-z0-9_-]{43})$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (
    !installation ||
    request.method !== "POST" ||
    !["/api/classic-mcp", "/api/mcp"].includes(new URL(request.url).pathname) ||
    !token
  )
    throw unauthorized();
  const db = getDb();
  const hash = hashOpaqueToken(token);
  const readGrant = () =>
    queryOne<{ id: string; userId: string; scopes: ClassicScope[] }>(
      db,
      `select session_id as id,user_id as "userId",scopes from classic_account_mcp_grants where token_hash=$1
       and origin=$2 and network=$3 and revoked_at is null and expires_at>extract(epoch from clock_timestamp())*1000`,
      [hash, installation.origin, installation.network],
    );
  const grant = await readGrant();
  if (!grant) throw unauthorized();
  if (!grant.scopes.includes(scope))
    throw new ClassicMcpError(`This connection needs ${scope}.`, 403);
  const user = await liveSender(grant, db);
  if (!(await readGrant())?.scopes.includes(scope)) throw unauthorized();
  return { id: user.id, email: user.email, name: user.name };
}

const changeSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create"),
    id: z.uuid(),
    expectedAccount: z.string().min(1).max(200),
    name: z.string().trim().min(1).max(64),
    scopes: z
      .array(z.enum(classicScopes))
      .min(1)
      .max(3)
      .refine((v) => new Set(v).size === v.length),
    minutes: z.literal([15, 60, 240]),
  }),
  z.strictObject({
    action: z.literal("revoke"),
    id: z.uuid(),
    expectedAccount: z.string().min(1).max(200),
  }),
]);

/** Only Better Auth's verified browser session can administer a classic grant. */
export async function accountGrantManagement(request: Request, body?: unknown) {
  const installation = trustedClassicMcpOrigin(request);
  if (
    !installation ||
    new URL(request.url).pathname !== "/api/account/agent-access" ||
    request.headers.has("authorization") ||
    !request.headers.has("cookie") ||
    (body !== undefined &&
      (request.method !== "POST" ||
        request.headers.get("origin") !== installation.origin))
  )
    throw new ClassicMcpError(
      "Manage agent access in your signed-in account settings.",
      403,
    );
  const { requireVerifiedSenderSession } =
    await import("../auth/route-session.ts");
  const authenticated = await requireVerifiedSenderSession(request);
  if (authenticated instanceof Response) return authenticated;
  const session = {
    id: authenticated.session.id,
    userId: authenticated.user.id,
  };
  const db = getDb();
  const user = await liveSender(session, db);
  const ids = [session.id, user.id, installation.origin, installation.network];
  if (request.method === "GET" && body === undefined) {
    const grants = await queryMany<ClassicGrantSummary>(
      db,
      `select g.id,g.name,g.scopes,g.expires_at as "expiresAt"
      from classic_account_mcp_grants g join public.session s on s.id=g.session_id and s."userId"=g.user_id
      where g.user_id=$2 and g.origin=$3 and g.network=$4 and g.revoked_at is null and s."expiresAt">clock_timestamp()
      and g.expires_at>extract(epoch from clock_timestamp())*1000 and exists(select 1 ${eligible})
      order by g.created_at desc`,
      ids,
    );
    return { accountId: user.id, grants };
  }
  const parsed = changeSchema.safeParse(body);
  if (!parsed.success || parsed.data.expectedAccount !== user.id)
    throw new ClassicMcpError(
      "Check the account, permissions and expiry.",
      400,
    );
  const input = parsed.data;
  const now = Date.now();
  if (input.action === "revoke") {
    const result = await queryOne<{ id: string }>(
      db,
      `update classic_account_mcp_grants set revoked_at=coalesce(revoked_at,$6)
      where user_id=$2 and origin=$3 and network=$4 and id=$5 and exists(select 1 ${eligible}) returning id`,
      [...ids, input.id, now],
    );
    if (!result) throw new ClassicMcpError("Connection not found.", 404);
    return { revoked: result.id };
  }
  const token = `sdoc_classic_${randomBytes(32).toString("base64url")}`;
  const grant = await queryOne<ClassicGrantSummary>(
    db,
    `insert into classic_account_mcp_grants
    (id,user_id,session_id,origin,network,name,token_hash,scopes,created_at,expires_at)
    select $5,$2,$1,$3,$4,$6,$7,$8,$9,least($10,(extract(epoch from s."expiresAt")*1000)::bigint)
    ${eligible} and s."expiresAt">to_timestamp($9::bigint/1000.0) on conflict (id) do nothing
    returning id,name,scopes,expires_at as "expiresAt"`,
    [
      ...ids,
      input.id,
      input.name,
      hashOpaqueToken(token),
      input.scopes,
      now,
      now + input.minutes * 60_000,
    ],
  );
  if (!grant)
    throw new ClassicMcpError(
      "Refresh the connection list. Tokens can be shown only once.",
      409,
    );
  return { grant, token };
}
