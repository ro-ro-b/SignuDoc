import { createHash } from "node:crypto";
import { createLocalJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { resolveAppUrl } from "../utils/env.ts";
import { WorkspaceError } from "./protocol.ts";

export const CALLBACK = "/api/workspace/enterprise/callback";
export const subjectSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}\|[!-~]+$/);
export const unavailable = () =>
  new WorkspaceError(
    "dual_unavailable",
    "Enterprise identity could not be verified. Try again shortly.",
    503,
  );
export const required = (
  message = "Verify your enterprise identity to enter this workspace.",
) => new WorkspaceError("enterprise_required", message, 403);

export function providerSettings(org: string) {
  const issuer = process.env.DUAL_ENTERPRISE_ISSUER;
  const clientId = process.env.DUAL_ENTERPRISE_CLIENT_ID;
  const secret = process.env.DUAL_ENTERPRISE_CLIENT_SECRET;
  const manager = process.env.DUAL_ENTERPRISE_MANAGEMENT_CLIENT_ID;
  const managerSecret = process.env.DUAL_ENTERPRISE_MANAGEMENT_CLIENT_SECRET;
  const app = process.env.APP_URL ? resolveAppUrl() : undefined;
  if (
    !issuer ||
    !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)?\.auth0\.com\/$/.test(issuer) ||
    org !== process.env.DUAL_ENTERPRISE_ORGANIZATION_ID ||
    !/^[a-f0-9]{24}$/.test(org) ||
    !clientId ||
    !secret ||
    !manager ||
    !managerSecret ||
    !app
  )
    throw unavailable();
  const appOrigin = new URL(app);
  if (
    appOrigin.username ||
    appOrigin.password ||
    appOrigin.search ||
    appOrigin.hash ||
    appOrigin.pathname !== "/" ||
    (appOrigin.protocol !== "https:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(appOrigin.hostname))
  )
    throw unavailable();
  return {
    issuer,
    clientId,
    secret,
    manager,
    managerSecret,
    callback: appOrigin.origin + CALLBACK,
  };
}
export type ProviderSettings = ReturnType<typeof providerSettings>;

async function request(
  provider: ProviderSettings,
  path: string,
  init: RequestInit,
  transport: typeof fetch,
) {
  try {
    return await transport(provider.issuer + path, {
      ...init,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
  } catch {
    throw unavailable();
  }
}
async function json(response: Response) {
  if (!response.ok) throw unavailable();
  try {
    return await response.json();
  } catch {
    throw unavailable();
  }
}

export async function verifyCode(
  p: ProviderSettings,
  code: string,
  verifier: string,
  nonce: string,
  subject: string,
  now: number,
  transport: typeof fetch,
) {
  const response = await request(
    p,
    "oauth/token",
    {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: p.clientId,
        client_secret: p.secret,
        code,
        code_verifier: verifier,
        redirect_uri: p.callback,
      }),
    },
    transport,
  );
  if (response.status === 400 || response.status === 401) throw required();
  const token = (await json(response))?.id_token;
  const keys = await json(
    await request(p, ".well-known/jwks.json", {}, transport),
  );
  if (typeof token !== "string" || !Array.isArray(keys?.keys))
    throw unavailable();
  try {
    const { payload } = await jwtVerify(token, createLocalJWKSet(keys), {
      issuer: p.issuer,
      audience: p.clientId,
      algorithms: ["RS256"],
      requiredClaims: ["iat", "exp", "sub", "nonce"],
      maxTokenAge: "5 min",
      currentDate: new Date(now),
    });
    if (
      payload.sub !== subject ||
      payload.nonce !== nonce ||
      payload.aud !== p.clientId ||
      (payload.azp !== undefined && payload.azp !== p.clientId) ||
      payload.org_id !== undefined ||
      payload.org_name !== undefined
    )
      throw required();
  } catch {
    throw required();
  }
}

// Cache only the server's read-only M2M access token. User status always travels
// to the authenticated, exact-user endpoint, including for existing sessions.
type ManagementGrant = {
  config: string;
  until: number;
  token: Promise<string>;
};
const managementTokens = new WeakMap<typeof fetch, ManagementGrant>();

function managementGrant(
  p: ProviderSettings,
  now: number,
  transport: typeof fetch,
) {
  const config = createHash("sha256")
    .update([p.issuer, p.manager, p.managerSecret].join("\0"))
    .digest("hex");
  const existing = managementTokens.get(transport);
  if (existing?.config === config && existing.until > now) return existing;
  // A warm instance shares both a usable grant and a single in-flight grant
  // request, which avoids spending the provider's M2M quota per navigation.
  const grant: ManagementGrant = { config, until: Infinity, token: issue() };
  managementTokens.set(transport, grant);
  return grant;
  async function issue() {
    try {
      const data = await json(
        await request(
          p,
          "oauth/token",
          {
            method: "POST",
            body: new URLSearchParams({
              grant_type: "client_credentials",
              client_id: p.manager,
              client_secret: p.managerSecret,
              audience: p.issuer + "api/v2/",
              scope: "read:users",
            }),
          },
          transport,
        ),
      );
      if (
        typeof data?.access_token !== "string" ||
        !data.access_token ||
        typeof data.token_type !== "string" ||
        data.token_type.toLowerCase() !== "bearer" ||
        !Number.isFinite(data.expires_in) ||
        data.expires_in <= 0 ||
        (data.scope !== undefined && data.scope !== "read:users")
      )
        throw unavailable();
      grant.until =
        now + Math.max(0, Math.min(86400, data.expires_in) - 30) * 1000;
      return data.access_token;
    } catch (error) {
      if (managementTokens.get(transport) === grant)
        managementTokens.delete(transport);
      throw error;
    }
  }
}

export async function subjectActive(
  p: ProviderSettings,
  subject: string,
  now: number,
  transport: typeof fetch,
) {
  const grant = managementGrant(p, now, transport);
  const token = await grant.token;
  const res = await request(
    p,
    "api/v2/users/" +
      encodeURIComponent(subject) +
      "?fields=user_id%2Cblocked&include_fields=true",
    { headers: { authorization: "Bearer " + token } },
    transport,
  );
  if (res.status === 404) return false;
  if (res.status === 401 && managementTokens.get(transport) === grant)
    managementTokens.delete(transport);
  const user = await json(res);
  if (
    user?.user_id !== subject ||
    (user.blocked !== undefined && typeof user.blocked !== "boolean")
  )
    throw unavailable();
  return user.blocked !== true;
}
