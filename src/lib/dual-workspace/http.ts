import { NextResponse } from "next/server";

import { getDb } from "../db/connection.ts";
import { rejectBots } from "../security/botid.ts";
import { logRouteError, logSecurityEvent } from "../security/logging.ts";
import { getClientIpAddress, getRequestPathname } from "../security/request.ts";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "../security/route-controls.ts";
import {
  resolveAppUrl,
  resolveAuthUrl,
  resolveDeploymentOrigins,
} from "../utils/env.ts";
import { readLimitedBody } from "../utils/limited-body.ts";
import { readWorkspaceMode } from "./config.ts";
import { logRef, sessionIdFor } from "./crypto.ts";
import { WorkspaceError } from "./protocol.ts";
import {
  readSessionToken,
  workspaceCookieName,
  type LoadedSession,
  type WorkspaceContext,
} from "./session.ts";

export { readSessionToken };

// What every workspace route shares: the mode, the cookie, the same-origin
// and JSON-only rules for anything that changes state, rate limits, and
// answers that never carry a token and are never cached.

export const NO_STORE = { "cache-control": "private, no-store" } as const;

const MAX_BODY_BYTES = 8 * 1024;

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

declare global {
  var __signudocWorkspaceProblemsLogged: boolean | undefined;
}

export function workspaceContextOrNull(): WorkspaceContext | null {
  const mode = readWorkspaceMode();

  if (
    mode.state === "invalid" &&
    !globalThis.__signudocWorkspaceProblemsLogged
  ) {
    // Said once per instance: the entry points stay hidden until fixed.
    globalThis.__signudocWorkspaceProblemsLogged = true;
    console.warn(
      `[workspace] Dual workspaces are switched off by their settings: ${mode.problems.join("; ")}.`,
    );
  }

  if (mode.state !== "on") {
    return null;
  }

  return {
    config: mode.config,
    database: getDb(),
    now: () => Date.now(),
    sleep: defaultSleep,
    transport: { bases: mode.config.bases },
  };
}

export function requireWorkspaceContext(): WorkspaceContext {
  const context = workspaceContextOrNull();

  if (!context) {
    throw new WorkspaceError(
      "workspace_off",
      "Workspaces are not available on this site.",
      404,
    );
  }

  return context;
}

function originOf(value: string | undefined): string | null {
  if (!value) {
    return null;
  }

  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * Anything that changes state must come from this site's own pages. With
 * the SameSite=Strict cookie and the JSON-only body this keeps other sites
 * from acting with a visitor's session.
 */
export function assertSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const allowed = new Set<string>();

  for (const candidate of [
    originOf(request.url),
    originOf(resolveAppUrl()),
    originOf(resolveAuthUrl()),
    ...resolveDeploymentOrigins().map((value) => originOf(value)),
  ]) {
    if (candidate) {
      allowed.add(candidate);
    }
  }

  if (!origin || !allowed.has(origin)) {
    throw new WorkspaceError(
      "forbidden",
      "This request did not come from this site.",
      403,
    );
  }
}

/** A JSON object body, at most 8 KB unless said otherwise, sent as application/json. */
export async function readJsonObject(
  request: Request,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();

  if (!contentType.startsWith("application/json")) {
    throw new WorkspaceError("invalid_request", "Send this as JSON.", 415);
  }

  const bytes = await readLimitedBody(request, maxBytes);

  if (!bytes) {
    throw new WorkspaceError(
      "invalid_request",
      "That request is too large.",
      413,
    );
  }

  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;

    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Answered below.
  }

  throw new WorkspaceError(
    "invalid_request",
    "That request was not valid JSON.",
    400,
  );
}

/** Bot check for routes that create accounts or cause email to be sent. */
export async function rejectAutomated(
  request: Request,
): Promise<Response | null> {
  return rejectBots(request);
}

/**
 * Counts this request against limits, per address and per whatever else is
 * given. Keys are stored hashed. Returns the 429 to send, or null.
 */
export async function limitRequest(
  request: Request,
  rules: Array<{
    category: string;
    key: Array<string | null | undefined>;
    limit: number;
    windowMs: number;
  }>,
): Promise<NextResponse | null> {
  for (const rule of rules) {
    const parts = rule.key.filter(
      (part): part is string => typeof part === "string" && part.length > 0,
    );

    // A rule about something the request does not have (no session yet, no
    // email) does not apply; it must not become one bucket for everyone.
    if (parts.length === 0) {
      continue;
    }

    const limited = await applyRateLimit({
      category: rule.category,
      key: buildRateLimitKey(["dual-workspace", rule.category, ...parts]),
      limit: rule.limit,
      message: "Too many attempts. Wait a little and try again.",
      request,
      windowMs: rule.windowMs,
    });

    if (limited) {
      limited.headers.set("cache-control", NO_STORE["cache-control"]);
      return limited;
    }
  }

  return null;
}

export function clientAddress(request: Request): string {
  return getClientIpAddress(request.headers) ?? "unknown";
}

/** A hashed handle on the session cookie, for rate limits. */
export function sessionKey(token: string | null): string | null {
  return token ? sessionIdFor(token) : null;
}

function setCookie(
  response: NextResponse,
  context: WorkspaceContext,
  session: LoadedSession | null,
  hadCookie: boolean,
) {
  const name = workspaceCookieName(context.config);

  if (session) {
    response.cookies.set(name, session.token, {
      httpOnly: true,
      maxAge: Math.max(
        1,
        Math.floor((session.row.expiresAt - context.now()) / 1000),
      ),
      path: "/",
      sameSite: "strict",
      secure: context.config.secureCookies,
    });
  } else if (hadCookie) {
    response.cookies.set(name, "", {
      httpOnly: true,
      maxAge: 0,
      path: "/",
      sameSite: "strict",
      secure: context.config.secureCookies,
    });
  }
}

/** A JSON answer that keeps the browser's cookie in step with the session. */
export function workspaceJson(
  context: WorkspaceContext,
  request: Request,
  body: Record<string, unknown>,
  session: LoadedSession | null | undefined,
  status = 200,
): NextResponse {
  const response = NextResponse.json(body, { headers: NO_STORE, status });

  if (session !== undefined) {
    setCookie(
      response,
      context,
      session,
      readSessionToken(request, context) !== null,
    );
  }

  return response;
}

const ENDS_SESSION = new Set([
  "credential_scope",
  "membership_ended",
  "session_ended",
  "session_required",
]);

const WORTH_LOGGING = new Set([
  "credential_scope",
  "dual_uncertain",
  "invite_unusable",
  "membership_ended",
  "organization_mismatch",
  "readback_mismatch",
]);

/** A refusal as its answer; anything unexpected is logged and hidden. */
export function workspaceErrorResponse(
  error: unknown,
  request: Request,
  category: string,
  context: WorkspaceContext | null,
): NextResponse {
  if (error instanceof WorkspaceError) {
    const response = NextResponse.json(
      {
        code: error.code,
        error: error.message,
        ...(error.detail ? { detail: error.detail } : {}),
        ...(error.retryAfterSeconds
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      },
      {
        headers: {
          ...NO_STORE,
          ...(error.retryAfterSeconds
            ? { "retry-after": String(error.retryAfterSeconds) }
            : {}),
        },
        status: error.status,
      },
    );

    if (context && ENDS_SESSION.has(error.code)) {
      setCookie(
        response,
        context,
        null,
        readSessionToken(request, context) !== null,
      );
    }

    if (WORTH_LOGGING.has(error.code)) {
      const token = context ? readSessionToken(request, context) : null;

      logSecurityEvent("warn", {
        category,
        ipAddress: getClientIpAddress(request.headers),
        message: `Dual workspace: ${error.code}.`,
        metadata: { session: token ? logRef(token) : null },
        path: getRequestPathname(request),
      });
    }

    return response;
  }

  logRouteError(error, {
    category,
    message: "Unexpected failure in a Dual workspace route.",
    path: getRequestPathname(request),
  });

  return NextResponse.json(
    {
      code: "internal",
      error: "Something went wrong. Nothing was sent twice; try again.",
    },
    { headers: NO_STORE, status: 500 },
  );
}
