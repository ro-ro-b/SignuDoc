import type { DbExecutor } from "../db/connection.ts";
import { callDual, type DualTransport } from "./client.ts";
import type { WorkspaceConfig } from "./config.ts";
import { accessTokenExpiry, parseRefresh } from "./contract.ts";
import {
  isWellFormedSessionToken,
  newSessionToken,
  openJson,
  randomId,
  sealJson,
  sessionIdFor,
} from "./crypto.ts";
import { SESSION_LIMITS, WorkspaceError } from "./protocol.ts";
import {
  deleteExpiredSessions,
  deleteSession,
  dropRefreshLease,
  finishRefresh,
  insertSession,
  readSession,
  takeRefreshLease,
  touchSession,
  writeSession,
  type SessionRow,
  type SessionStage,
  type WorkspaceRole,
} from "./store.ts";

// A workspace session: an opaque, host-only, HttpOnly, SameSite=Strict
// cookie in the browser; a row keyed by the cookie's hash on the server;
// Dual's tokens sealed in that row. The browser never receives a Dual token,
// and no Dual token is ever put in a URL, a page, a log line or a response.
//
// Dual's access tokens last about fifteen minutes and its refresh tokens
// work once: a spent one presented again ends the session everywhere. So
// one request at a time refreshes (a lease on the row), and a refresh whose
// answer is lost ends the session here rather than risking the token twice.

export type WorkspaceContext = {
  enterpriseFetch?: typeof fetch;
  config: WorkspaceConfig;
  database: DbExecutor;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  transport: DualTransport;
};

export type SessionSecrets = {
  accessToken: string | null;
  /**
   * When the person, signing up here, agreed to have their organization
   * created once their email is verified (the consent box with the name).
   * Only a new sign-up has it; it is used once, by "Verify and create".
   */
  creationConsentAt: number | null;
  email: string;
  /**
   * After a sign-in, the workspaces here this account owns or is a member of when
   * there is more than one, for the person to pick from. Each pick is
   * checked with Dual again before it is used.
   */
  memberChoices: MemberChoice[] | null;
  /** The name typed at sign-up, until an organization exists. */
  organizationName: string | null;
  /**
   * The name of an organization this account owns that was not created
   * here, when Dual last said so. Never used for anything but saying it.
   */
  ownedElsewhere: string | null;
  refreshToken: string | null;
  walletAddress: string | null;
};

export type MemberChoice = {
  name: string;
  organizationId: string;
  workspaceId: string;
};

/** At most this many workspaces are offered to pick from. */
export const MEMBER_CHOICES_MAX = 10;

/** The server-side session. Opening it for a connector never yields a browser cookie. */
export type WorkspaceSession = {
  row: SessionRow;
  secrets: SessionSecrets;
};

export type LoadedSession = WorkspaceSession & {
  /** The cookie value. Only ever sent back to the browser that holds it. */
  token: string;
};

const SEALED_PURPOSE = "session-secrets";

export function workspaceCookieName(
  config: Pick<WorkspaceConfig, "secureCookies" | "localCookieScope">,
): string {
  // __Host-: Secure, Path=/, no Domain, so no other host can set or read it.
  const name = config.secureCookies ? "__Host-signudoc-dual" : "signudoc-dual";
  return config.localCookieScope ? `${name}-${config.localCookieScope}` : name;
}

/** The workspace cookie's value from a request, if it has a usable one. */
export function readSessionToken(
  request: Request,
  context: WorkspaceContext,
): string | null {
  const name = workspaceCookieName(context.config);
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1 || part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    return isWellFormedSessionToken(value) ? value : null;
  }
  return null;
}

function lifetimeFor(stage: SessionStage): number {
  if (stage === "sign_in") {
    return SESSION_LIMITS.signInMs;
  }

  return stage === "active"
    ? SESSION_LIMITS.activeMs
    : SESSION_LIMITS.onboardingMs;
}

function sealSecrets(
  context: WorkspaceContext,
  id: string,
  secrets: SessionSecrets,
): Buffer {
  return sealJson(context.config.key, { v: 1, ...secrets }, id, SEALED_PURPOSE);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function timeOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function choicesOrNull(value: unknown): MemberChoice[] | null {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MEMBER_CHOICES_MAX
  ) {
    return null;
  }

  const choices: MemberChoice[] = [];

  for (const item of value as unknown[]) {
    const record = (typeof item === "object" && item !== null ? item : {}) as
      Record<string, unknown>;
    const name = stringOrNull(record.name);
    const organizationId = stringOrNull(record.organizationId);
    const workspaceId = stringOrNull(record.workspaceId);

    if (!name || !organizationId || !workspaceId) {
      return null;
    }

    choices.push({ name, organizationId, workspaceId });
  }

  return choices;
}

function unsealSecrets(
  context: WorkspaceContext,
  row: SessionRow,
): SessionSecrets | null {
  // Sealed under another key (the secret was rotated): not readable, so the
  // session is over.
  if (row.keyId !== context.config.keyId) {
    return null;
  }

  const value = openJson(
    context.config.key,
    row.sealed,
    row.id,
    SEALED_PURPOSE,
  );

  if (
    typeof value !== "object" ||
    value === null ||
    !("v" in value) ||
    value.v !== 1 ||
    !("email" in value) ||
    typeof value.email !== "string"
  ) {
    return null;
  }

  const record = value as Record<string, unknown>;

  return {
    accessToken: stringOrNull(record.accessToken),
    creationConsentAt: timeOrNull(record.creationConsentAt),
    email: value.email,
    memberChoices: choicesOrNull(record.memberChoices),
    organizationName: stringOrNull(record.organizationName),
    ownedElsewhere: stringOrNull(record.ownedElsewhere),
    refreshToken: stringOrNull(record.refreshToken),
    walletAddress: stringOrNull(record.walletAddress),
  };
}

export async function createSession(
  context: WorkspaceContext,
  input: {
    accessExpiresAt: number | null;
    accessOrgId: string | null;
    /** Owner unless said otherwise: every session before teammates was. */
    role?: WorkspaceRole;
    secrets: Omit<SessionSecrets, "memberChoices"> &
      Partial<Pick<SessionSecrets, "memberChoices">>;
    stage: SessionStage;
    walletId: string | null;
    workspaceId: string | null;
  },
): Promise<LoadedSession> {
  const token = newSessionToken();
  const id = sessionIdFor(token);
  const now = context.now();
  const secrets: SessionSecrets = { memberChoices: null, ...input.secrets };
  const sealed = sealSecrets(context, id, secrets);
  const expiresAt = now + lifetimeFor(input.stage);
  const role = input.role ?? "owner";

  await insertSession(context.database, {
    accessExpiresAt: input.accessExpiresAt,
    accessOrgId: input.accessOrgId,
    expiresAt,
    id,
    keyId: context.config.keyId,
    now,
    role,
    sealed,
    stage: input.stage,
    walletId: input.walletId,
    workspaceId: input.workspaceId,
  });

  // Now and then, clear sessions that ran out, so the table stays small
  // without a job of its own.
  if (Math.random() < 0.05) {
    void deleteExpiredSessions(
      context.database,
      now,
      SESSION_LIMITS.idleMs,
    ).catch(() => undefined);
  }

  return {
    row: {
      accessExpiresAt: input.accessExpiresAt,
      accessOrgId: input.accessOrgId,
      createdAt: now,
      expiresAt,
      id,
      keyId: context.config.keyId,
      lastSeenAt: now,
      refreshLeaseId: null,
      refreshLeaseUntil: null,
      role,
      sealed,
      stage: input.stage,
      version: 0,
      walletId: input.walletId,
      workspaceId: input.workspaceId,
    },
    secrets,
    token,
  };
}

function checkedSession(
  context: WorkspaceContext,
  row: SessionRow,
): WorkspaceSession | null {
  const now = context.now();
  const idle =
    row.stage === "active" && row.lastSeenAt + SESSION_LIMITS.idleMs <= now;
  if (row.expiresAt <= now || idle) return null;

  const secrets = unsealSecrets(context, row);
  return secrets ? { row, secrets } : null;
}

/** The grant's session ID comes from the verified database row. */
export async function loadGrantedSession(
  context: WorkspaceContext,
  sessionId: string,
): Promise<WorkspaceSession | null> {
  const row = await readSession(context.database, sessionId);
  // Connector activity must not keep the browser's idle session alive.
  return row ? checkedSession(context, row) : null;
}

/** The session this cookie value names, or null when it has none (any more). */
export async function loadSession(
  context: WorkspaceContext,
  token: string | null | undefined,
): Promise<LoadedSession | null> {
  if (!isWellFormedSessionToken(token)) return null;
  const row = await readSession(context.database, sessionIdFor(token));
  if (!row) return null;
  const session = checkedSession(context, row);
  if (!session) {
    await deleteSession(context.database, row.id);
    return null;
  }

  await touchSession(
    context.database,
    row.id,
    context.now(),
    SESSION_LIMITS.touchEveryMs,
  ).catch(() => undefined);

  return { ...session, token };
}

export type SessionUpdate = {
  accessExpiresAt?: number | null;
  accessOrgId?: string | null;
  role?: WorkspaceRole;
  secrets?: Partial<SessionSecrets>;
  stage?: SessionStage;
  walletId?: string | null;
  workspaceId?: string | null;
};

/** Saves changes, unless another request changed the session first. */
export async function saveSession(
  context: WorkspaceContext,
  session: LoadedSession,
  update: SessionUpdate,
): Promise<LoadedSession> {
  const secrets: SessionSecrets = { ...session.secrets, ...update.secrets };
  const sealed = sealSecrets(context, session.row.id, secrets);
  const now = context.now();
  const stage = update.stage ?? session.row.stage;
  const expiresAt =
    update.stage && update.stage !== session.row.stage
      ? now + lifetimeFor(update.stage)
      : undefined;
  const version = await writeSession(
    context.database,
    session.row.id,
    session.row.version,
    {
      accessExpiresAt: update.accessExpiresAt,
      accessOrgId: update.accessOrgId,
      expiresAt,
      keyId: context.config.keyId,
      role: update.role,
      sealed,
      stage: update.stage,
      walletId: update.walletId,
      workspaceId: update.workspaceId,
    },
  );

  if (version === null) {
    throw new WorkspaceError(
      "wrong_step",
      "This sign-in changed in another tab. Reload the page to carry on.",
      409,
    );
  }

  return {
    row: {
      ...session.row,
      accessExpiresAt:
        update.accessExpiresAt === undefined
          ? session.row.accessExpiresAt
          : update.accessExpiresAt,
      accessOrgId:
        update.accessOrgId === undefined
          ? session.row.accessOrgId
          : update.accessOrgId,
      expiresAt: expiresAt ?? session.row.expiresAt,
      role: update.role ?? session.row.role,
      sealed,
      stage,
      version,
      walletId:
        update.walletId === undefined ? session.row.walletId : update.walletId,
      workspaceId:
        update.workspaceId === undefined
          ? session.row.workspaceId
          : update.workspaceId,
    },
    secrets,
    token: session.token,
  };
}

/** Ends a session here, and at Dual too when asked. Never throws for Dual's answer. */
export async function endSession(
  context: WorkspaceContext,
  session: LoadedSession,
  { signOutAtDual }: { signOutAtDual: boolean },
): Promise<void> {
  await deleteSession(context.database, session.row.id);

  if (signOutAtDual && session.secrets.refreshToken) {
    // "Send the refresh token, not the access token." Signing out a session
    // that already ended succeeds, so there is nothing to handle.
    await callDual(
      "signOut",
      { credential: { kind: "refresh", token: session.secrets.refreshToken } },
      context.transport,
    ).catch(() => undefined);
  }
}

export function sessionEnded(): WorkspaceError {
  return new WorkspaceError(
    "session_ended",
    "Your Dual session has ended. Sign in again with a code to carry on.",
    401,
  );
}

function reload<T extends WorkspaceSession>(
  context: WorkspaceContext,
  row: SessionRow,
  previous: T,
): T {
  const secrets = unsealSecrets(context, row);

  if (!secrets) {
    throw sessionEnded();
  }

  return { ...previous, row, secrets };
}

/**
 * The session with an access token that has at least a minute left,
 * refreshed if needed. `force` refreshes even so, unless another request
 * already refreshed since `session` was read.
 */
export async function freshAccess<T extends WorkspaceSession>(
  context: WorkspaceContext,
  session: T,
  { force = false }: { force?: boolean } = {},
): Promise<T> {
  const startVersion = session.row.version;
  let current = session;

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const { accessToken, refreshToken } = current.secrets;

    if (!accessToken || !refreshToken) {
      throw sessionEnded();
    }

    const now = context.now();
    const stillGood =
      (current.row.accessExpiresAt ?? 0) - now > SESSION_LIMITS.refreshMarginMs;
    const refreshedElsewhere = current.row.version !== startVersion;

    if (stillGood && (!force || refreshedElsewhere)) {
      return current;
    }

    const leaseId = randomId("lease");
    const leased = await takeRefreshLease(context.database, {
      expectedVersion: current.row.version,
      id: current.row.id,
      leaseId,
      now,
      until: now + SESSION_LIMITS.refreshLeaseMs,
    });

    if (!leased) {
      // Another request is refreshing (or just did). Wait for it, then read
      // the row again rather than spending the refresh token twice.
      await context.sleep(Math.min(200 * (attempt + 1), 1500));

      const row = await readSession(context.database, current.row.id);

      if (!row) {
        throw sessionEnded();
      }

      current = reload(context, row, current);
      continue;
    }

    const outcome = await callDual(
      "refreshSession",
      { credential: { kind: "refresh", token: refreshToken } },
      context.transport,
    );

    if (outcome.kind === "rate_limited" || outcome.kind === "unavailable") {
      // Not processed: the refresh token is still good for the next try.
      await dropRefreshLease(context.database, current.row.id, leaseId);

      throw outcome.kind === "rate_limited"
        ? new WorkspaceError(
            "dual_rate_limited",
            "Dual is busy. Wait a moment and try again.",
            429,
            { retryAfterSeconds: outcome.retryAfterSeconds },
          )
        : new WorkspaceError(
            "dual_unavailable",
            "Dual could not be reached. Try again in a moment.",
            503,
          );
    }

    if (outcome.kind !== "ok") {
      // Refused, or no clear answer: the refresh token is spent or may be.
      // Presenting it again could end the session everywhere, so this
      // session ends here instead.
      await deleteSession(context.database, current.row.id);
      throw sessionEnded();
    }

    let refreshed: ReturnType<typeof parseRefresh>;

    try {
      refreshed = parseRefresh(outcome.json);
    } catch {
      await deleteSession(context.database, current.row.id);
      throw sessionEnded();
    }

    const secrets: SessionSecrets = {
      ...current.secrets,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? refreshToken,
    };
    const sealed = sealSecrets(context, current.row.id, secrets);
    const accessExpiresAt = accessTokenExpiry(refreshed.accessToken, now, {
      assumedMs: SESSION_LIMITS.assumedAccessMs,
      maxMs: SESSION_LIMITS.maxAccessMs,
    });
    const version = await finishRefresh(context.database, {
      accessExpiresAt,
      id: current.row.id,
      keyId: context.config.keyId,
      leaseId,
      sealed,
    });

    if (version === null) {
      // The lease ran out and someone else may have refreshed with the same
      // token. Dual treats that as theft, so stop here.
      await deleteSession(context.database, current.row.id);
      throw sessionEnded();
    }

    return {
      ...current,
      row: {
        ...current.row,
        accessExpiresAt,
        refreshLeaseId: null,
        refreshLeaseUntil: null,
        sealed,
        version,
      },
      secrets,
    };
  }

  throw new WorkspaceError(
    "dual_unavailable",
    "Your session is busy. Try again in a moment.",
    503,
  );
}

/** The access credential for an identity call before an organization is chosen. */
export function accountCredential(session: LoadedSession) {
  if (!session.secrets.accessToken) {
    throw sessionEnded();
  }

  return {
    kind: "access" as const,
    organizationId: session.row.accessOrgId,
    token: session.secrets.accessToken,
  };
}
