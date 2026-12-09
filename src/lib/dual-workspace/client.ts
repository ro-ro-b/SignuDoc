import { randomUUID } from "node:crypto";

import type { WorkspaceBases } from "./config.ts";
import { DUAL_ID_PATTERN, WorkspaceError, workspaceNetwork, workspaceNetworkOrigin, type DualPlane } from "./protocol.ts";

// The app's only way to talk to Dual on a workspace's behalf: an allowlist
// of named operations, each with its host, method, path, query and the kind
// of credential it carries. There is no generic proxy, and nothing the
// browser sends can choose a host, a path or a header.
//
// - Identity operations go to Dual's production API (accounts, sessions,
//   organizations). Network operations go to the selected gateway, and only
//   with an access token scoped to the organization they name.
// - Redirects are never followed. Every exchange has a deadline and a size
//   limit.
// - A read that fails is tried again a bounded number of times; that is
//   safe because it changes nothing. A write is sent once. When its answer
//   is lost or ambiguous the outcome is "uncertain" and the caller
//   reconciles by reading, never by sending again.
// - Tokens go in the Authorization header and nowhere else, and nothing
//   here logs anything.

export type DualCredential =
  | { kind: "none" }
  | { kind: "access"; organizationId: string | null; token: string }
  | { kind: "refresh"; token: string };

type OperationSpec = {
  auth: "access" | "none" | "refresh";
  body: "json" | "none";
  /** A GET that changes something at Dual: sent once, like a write. */
  consumes?: true;
  method: "GET" | "POST";
  params: readonly string[];
  path: string;
  plane: DualPlane;
  query: readonly string[];
  /**
   * "path": the access token must be scoped to the organization in the
   * path. "organization": to some organization (the caller checks which).
   */
  scope: "none" | "organization" | "path";
};

export const DUAL_OPERATIONS = {
  // Identity, on Dual's production API. Organization ids are shared by
  // every platform, so creating, listing and switching happen here.
  registerAccount: {
    auth: "none",
    body: "json",
    method: "POST",
    params: [],
    path: "/organizations/wallets",
    plane: "identity",
    query: [],
    scope: "none",
  },
  verifyEmail: {
    auth: "none",
    body: "json",
    method: "POST",
    params: [],
    path: "/auth/verify",
    plane: "identity",
    query: [],
    scope: "none",
  },
  resendVerification: {
    auth: "access",
    body: "json",
    method: "POST",
    params: [],
    path: "/auth/verification-code",
    plane: "identity",
    query: [],
    scope: "none",
  },
  requestSignInCode: {
    auth: "none",
    body: "json",
    method: "POST",
    params: [],
    path: "/auth/otp",
    plane: "identity",
    query: [],
    scope: "none",
  },
  sendConsolePasswordEmail: {
    auth: "none",
    body: "json",
    method: "POST",
    params: [],
    path: "/auth/password",
    plane: "identity",
    query: [],
    scope: "none",
  },
  signIn: {
    auth: "none",
    body: "json",
    method: "POST",
    params: [],
    path: "/auth/login",
    plane: "identity",
    query: [],
    scope: "none",
  },
  refreshSession: {
    auth: "refresh",
    body: "none",
    method: "POST",
    params: [],
    path: "/auth/refresh-token",
    plane: "identity",
    query: [],
    scope: "none",
  },
  signOut: {
    auth: "refresh",
    body: "none",
    method: "POST",
    params: [],
    path: "/auth/logout",
    plane: "identity",
    query: [],
    scope: "none",
  },
  readAccount: {
    auth: "access",
    body: "none",
    method: "GET",
    params: [],
    path: "/wallets/me",
    plane: "identity",
    query: [],
    scope: "none",
  },
  listMemberships: {
    auth: "access",
    body: "none",
    method: "GET",
    params: [],
    path: "/organizations",
    plane: "identity",
    query: ["limit", "next", "role_name"],
    scope: "none",
  },
  createOrganization: {
    auth: "access",
    body: "json",
    method: "POST",
    params: [],
    path: "/organizations",
    plane: "identity",
    query: [],
    scope: "none",
  },
  switchOrganization: {
    auth: "access",
    body: "json",
    method: "POST",
    params: [],
    path: "/organizations/switch",
    plane: "identity",
    query: [],
    scope: "none",
  },
  readOrganization: {
    auth: "access",
    body: "none",
    method: "GET",
    params: ["organizationId"],
    path: "/organizations/{organizationId}",
    plane: "identity",
    query: [],
    scope: "path",
  },
  readMyRole: {
    auth: "access",
    body: "none",
    method: "GET",
    params: ["organizationId"],
    path: "/organizations/{organizationId}/myrole",
    plane: "identity",
    query: [],
    scope: "path",
  },
  // Teammates. Dual emails the invitation itself; its link is accepted with
  // confirmInvite, which needs no credential, may create the account, and
  // works once: never retried, an unclear answer is "uncertain".
  createMember: {
    auth: "access",
    body: "json",
    method: "POST",
    params: ["organizationId"],
    path: "/organizations/{organizationId}/members",
    plane: "identity",
    query: [],
    scope: "path",
  },
  confirmInvite: {
    auth: "none",
    body: "none",
    consumes: true,
    method: "GET",
    params: ["organizationId"],
    path: "/organizations/{organizationId}/invite",
    plane: "identity",
    query: ["member_id", "token"],
    scope: "none",
  },
  // The faucet is available only on Sandbox. Other reads use the selected network.
  readBalance: {
    auth: "access",
    body: "none",
    method: "GET",
    params: ["organizationId"],
    path: "/organizations/{organizationId}/balance",
    plane: "network",
    query: [],
    scope: "path",
  },
  readFaucet: {
    auth: "access",
    body: "none",
    method: "GET",
    params: ["organizationId"],
    path: "/organizations/{organizationId}/faucet",
    plane: "sandbox",
    query: [],
    scope: "path",
  },
  claimFaucet: {
    auth: "access",
    body: "none",
    method: "POST",
    params: ["organizationId"],
    path: "/organizations/{organizationId}/faucet",
    plane: "sandbox",
    query: [],
    scope: "path",
  },
  createCardTopupQuote: {
    auth: "access",
    body: "json",
    method: "POST",
    params: ["organizationId"],
    path: "/organizations/{organizationId}/topups",
    plane: "mainnet",
    query: [],
    scope: "path",
  },
  readCardTopup: {
    auth: "access",
    body: "none",
    method: "GET",
    params: ["organizationId", "topupId"],
    path: "/organizations/{organizationId}/topups/{topupId}",
    plane: "mainnet",
    query: [],
    scope: "path",
  },
  listActions: {
    auth: "access",
    body: "none",
    method: "GET",
    params: [],
    path: "/ebus/action-logs",
    plane: "network",
    query: ["limit"],
    scope: "organization",
  },
  listObjects: {
    auth: "access",
    body: "none",
    method: "GET",
    params: [],
    path: "/objects",
    plane: "network",
    query: ["limit"],
    scope: "organization",
  },
  listTemplates: {
    auth: "access",
    body: "none",
    method: "GET",
    params: [],
    path: "/templates",
    plane: "network",
    query: ["limit", "order", "next", "org_id"],
    scope: "organization",
  },
} as const satisfies Record<string, OperationSpec>;

export type DualOperationName = keyof typeof DUAL_OPERATIONS;

export type DualLimits = {
  attempts: number;
  backoffMs: readonly number[];
  maxResponseBytes: number;
  timeoutMs: number;
};

export const DUAL_LIMITS: DualLimits = {
  attempts: 3,
  backoffMs: [300, 900],
  maxResponseBytes: 512 * 1024,
  timeoutMs: 15_000,
};

export type DualTransport = {
  bases: WorkspaceBases;
  fetch?: typeof fetch;
  limits?: DualLimits;
  sleep?: (ms: number) => Promise<void>;
};

export type DualOutcome =
  | { json: unknown; kind: "ok"; requestId: string | null; status: number }
  /** A definite no. Nothing happened. */
  | {
      code: number | null;
      kind: "refused";
      requestId: string | null;
      status: number;
    }
  /** 401: an expired token, or (Dual answers the same) no permission. */
  | {
      code: number | null;
      kind: "unauthenticated";
      requestId: string | null;
      status: 401;
    }
  /** 429. Nothing happened; wait. */
  | {
      code: number | null;
      kind: "rate_limited";
      requestId: string | null;
      retryAfterSeconds: number | null;
      status: 429;
    }
  /** A read that could not be completed. Nothing happened. */
  | {
      code: number | null;
      kind: "unavailable";
      requestId: string | null;
      status: number | null;
    }
  /** A write whose outcome is not known. Reconcile by reading. */
  | {
      code: number | null;
      kind: "uncertain";
      requestId: string | null;
      status: number | null;
    };

export type DualCallInput = {
  body?: Record<string, unknown>;
  credential: DualCredential;
  params?: Record<string, string>;
  query?: Record<string, string>;
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function misuse(message: string): WorkspaceError {
  // A programming error, not something a person can fix: refused before
  // anything leaves this process.
  return new WorkspaceError("invalid_request", message, 500);
}

class ResponseTooLarge extends Error {}

async function readLimited(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  if (!response.body) {
    return Buffer.alloc(0);
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    total += value.byteLength;

    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLarge();
    }

    chunks.push(Buffer.from(value));
  }

  return Buffer.concat(chunks);
}

function parseJson(bytes: Buffer): { json: unknown; valid: boolean } {
  const text = bytes.toString("utf8").trim();

  if (text.length === 0) {
    return { json: {}, valid: true };
  }

  try {
    return { json: JSON.parse(text) as unknown, valid: true };
  } catch {
    return { json: null, valid: false };
  }
}

function readErrorCode(bytes: Buffer): number | null {
  const { json } = parseJson(bytes);

  if (
    typeof json === "object" &&
    json !== null &&
    "code" in json &&
    typeof json.code === "number" &&
    Number.isInteger(json.code)
  ) {
    return json.code;
  }

  return null;
}

/** Retry-After as seconds, from either form the header may take. */
export function parseRetryAfter(
  value: string | null,
  now: number = Date.now(),
): number | null {
  if (!value) {
    return null;
  }

  const trimmed = value.trim();

  if (/^[0-9]{1,6}$/.test(trimmed)) {
    return Math.max(1, Number(trimmed));
  }

  const at = Date.parse(trimmed);

  if (Number.isNaN(at)) {
    return null;
  }

  return Math.max(1, Math.ceil((at - now) / 1000));
}

function buildUrl(
  spec: OperationSpec,
  bases: WorkspaceBases,
  params: Record<string, string>,
  query: Record<string, string>,
): URL {
  if (spec.plane === "sandbox" && workspaceNetwork(bases) !== "sandbox") {
    throw new WorkspaceError("faucet_unavailable", "The faucet is available on Dual Sandbox only.", 404);
  }
  if (spec.plane === "mainnet" && workspaceNetwork(bases) !== "mainnet") {
    throw new WorkspaceError("not_found", "Card top-ups are available on Dual Mainnet only.", 404);
  }
  const base = spec.plane === "identity" ? bases.identity : workspaceNetworkOrigin(bases);
  const pathname = spec.path
    .replace("{organizationId}", params.organizationId ?? "")
    .replace("{topupId}", params.topupId ?? "");
  const url = new URL(`${base}${pathname}`);

  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value);
  }

  // The answer has to be the host and path this operation names, and
  // nothing a value could have bent.
  const expected = new URL(base);
  const expectedPath = `${expected.pathname.replace(/\/+$/, "")}${pathname}`;

  if (url.origin !== expected.origin || url.pathname !== expectedPath) {
    throw misuse("A Dual request was built for the wrong address.");
  }

  return url;
}

function checkInput(spec: OperationSpec, input: DualCallInput) {
  const params = input.params ?? {};
  const query = input.query ?? {};

  for (const key of spec.params) {
    const value = params[key];

    if (typeof value !== "string" || !DUAL_ID_PATTERN.test(value)) {
      throw new WorkspaceError(
        "invalid_request",
        "That organization id is not one Dual issues.",
        400,
      );
    }
  }

  for (const key of Object.keys(params)) {
    if (!spec.params.includes(key)) {
      throw misuse(`Unexpected path value ${key}.`);
    }
  }

  for (const [key, value] of Object.entries(query)) {
    if (!spec.query.includes(key) || typeof value !== "string") {
      throw misuse(`Unexpected query value ${key}.`);
    }
  }

  const { credential } = input;

  if (spec.auth !== credential.kind) {
    throw misuse("A Dual request was given the wrong kind of credential.");
  }

  if (spec.scope !== "none" || spec.plane !== "identity") {
    if (credential.kind !== "access" || !credential.organizationId) {
      throw new WorkspaceError(
        "credential_scope",
        "This session is not signed in to an organization yet.",
        409,
      );
    }

    if (
      (spec.scope === "path" &&
        credential.organizationId !== params.organizationId) ||
      (query.org_id !== undefined && query.org_id !== credential.organizationId)
    ) {
      throw new WorkspaceError(
        "credential_scope",
        "This session is signed in to a different organization.",
        409,
      );
    }
  }

  if (spec.body === "none" && input.body !== undefined) {
    throw misuse("This Dual request takes no body.");
  }

  if (
    spec.body === "json" &&
    (typeof input.body !== "object" || input.body === null)
  ) {
    throw misuse("This Dual request needs a body.");
  }
}

/** One allowed request to Dual, classified so that callers can act safely. */
export async function callDual(
  name: DualOperationName,
  input: DualCallInput,
  transport: DualTransport,
): Promise<DualOutcome> {
  const spec: OperationSpec = DUAL_OPERATIONS[name];

  checkInput(spec, input);

  const limits = transport.limits ?? DUAL_LIMITS;
  const fetchImpl = transport.fetch ?? globalThis.fetch;
  const sleep = transport.sleep ?? defaultSleep;
  const url = buildUrl(
    spec,
    transport.bases,
    input.params ?? {},
    input.query ?? {},
  );
  const headers: Record<string, string> = {
    accept: "application/json",
    "x-request-id": randomUUID(),
  };

  if (input.credential.kind !== "none") {
    headers.authorization = `Bearer ${input.credential.token}`;
  }

  if (spec.body === "json") {
    headers["content-type"] = "application/json";
  }

  const isRead = spec.method === "GET" && spec.consumes !== true;
  const attempts = isRead ? Math.max(1, limits.attempts) : 1;
  let last: DualOutcome = {
    code: null,
    kind: isRead ? "unavailable" : "uncertain",
    requestId: null,
    status: null,
  };

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) {
      await sleep(
        limits.backoffMs[attempt - 2] ??
          limits.backoffMs[limits.backoffMs.length - 1] ??
          500,
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
    let response: Response;
    let bytes: Buffer;

    try {
      response = await fetchImpl(url, {
        body: spec.body === "json" ? JSON.stringify(input.body) : undefined,
        cache: "no-store",
        headers,
        method: spec.method,
        redirect: "manual",
        signal: controller.signal,
      });
      bytes = await readLimited(response, limits.maxResponseBytes);
    } catch {
      clearTimeout(timer);
      // No complete answer. A read changed nothing and may be tried again;
      // a write may or may not have been processed.
      last = {
        code: null,
        kind: isRead ? "unavailable" : "uncertain",
        requestId: null,
        status: null,
      };
      continue;
    } finally {
      clearTimeout(timer);
    }

    const requestId = response.headers.get("x-request-id");
    const status = response.status;

    if (status >= 200 && status < 300) {
      const parsed = parseJson(bytes);

      if (parsed.valid) {
        return { json: parsed.json, kind: "ok", requestId, status };
      }

      last = {
        code: null,
        kind: isRead ? "unavailable" : "uncertain",
        requestId,
        status,
      };
      continue;
    }

    const code = readErrorCode(bytes);

    if (status === 429) {
      const retryAfterSeconds = parseRetryAfter(
        response.headers.get("retry-after"),
      );

      last = {
        code,
        kind: "rate_limited",
        requestId,
        retryAfterSeconds,
        status,
      };

      // A read may wait a moment and try again; never long, and never a write.
      if (isRead && attempt < attempts && (retryAfterSeconds ?? 1) <= 2) {
        continue;
      }

      return last;
    }

    if (status === 401) {
      return { code, kind: "unauthenticated", requestId, status };
    }

    if (status >= 400 && status < 500 && status !== 408) {
      return { code, kind: "refused", requestId, status };
    }

    // 3xx (never followed), 408 and 5xx.
    if (isRead) {
      last = { code, kind: "unavailable", requestId, status };
      continue;
    }

    // "We could not take the request safely": nothing was taken.
    if (status === 503 && code === 14) {
      return { code, kind: "unavailable", requestId, status };
    }

    return { code, kind: "uncertain", requestId, status };
  }

  return last;
}
