import { randomBytes, randomUUID } from "node:crypto";

import { canonicalJson } from "../utils/canonical-json.ts";
import { parseRetryAfter, type DualOutcome } from "../dual-workspace/client.ts";
import type { WorkspaceBases } from "../dual-workspace/config.ts";
import {
  workspaceNetwork,
  workspaceNetworkOrigin,
} from "../dual-workspace/protocol.ts";
import {
  ACTION_ID_PATTERN,
  API_KEY_ID_PATTERN,
  DUAL_ADDRESS_PATTERN,
  DUAL_ID_PATTERN,
  TenantError,
  type TenantRefusalReason,
} from "./protocol.ts";

// The only way tenant sending talks to its installation's Dual network: an allowlist of named
// operations, each with a fixed method, path, query and kind of credential.
// The host is set by the installation or the local stand-in;
// nothing a browser sends can choose a host, a path or a header.
//
// - "session": the sender's own access token, scoped to their organization
//   (Authorization: Bearer). Only while the sender is signed in.
// - "authority": the agreement's least-privilege API key (x-api-key), for
//   the writes made after the sender has left.
// - "none": public reads. Each carries a fresh cache-busting value, so what
//   is compared is Dual's state now, not a cached answer.
//
// Reads (and POST /ebus/prepare, which changes nothing) are tried again a
// bounded number of times. Every other write is sent exactly once; when its
// answer is lost the outcome is "uncertain", and the caller settles it by
// reading, never by sending again. Redirects are never followed, every
// exchange has a deadline and a size limit, and nothing here logs. A
// refusal's message is read here only to give it a label from an allowlist;
// the message itself goes no further.

/** An answer, and for a refusal the label of Dual's stated reason. */
export type TenantOutcome = DualOutcome & { reason?: TenantRefusalReason };

export type TenantCredential =
  | { kind: "none" }
  | { kind: "session"; organizationId: string; token: string }
  | { kind: "authority"; organizationId: string; secret: string };

type ParamName = "keyId" | "objectId" | "organizationId" | "templateId";

type OperationSpec = {
  auth: readonly TenantCredential["kind"][];
  body: "json" | "none";
  method: "DELETE" | "GET" | "POST";
  params: readonly ParamName[];
  path: string;
  /** Public reads: answered from caches unless asked for afresh. */
  fresh: boolean;
  query: readonly string[];
  /** Safe to try again: changes nothing at Dual. */
  repeatable: boolean;
  /** The token's organization must be the one in the path. */
  scoped: boolean;
};

export const TENANT_OPERATIONS = {
  readBalance: {
    auth: ["session"],
    body: "none",
    fresh: false,
    method: "GET",
    params: ["organizationId"],
    path: "/organizations/{organizationId}/balance",
    query: [],
    repeatable: true,
    scoped: true,
  },
  readNetworkFees: {
    auth: ["none"],
    body: "none",
    fresh: true,
    method: "GET",
    params: [],
    path: "/public/network/fees",
    query: [],
    repeatable: true,
    scoped: false,
  },
  createTemplate: {
    auth: ["session"],
    body: "json",
    fresh: false,
    method: "POST",
    params: [],
    path: "/templates",
    query: [],
    repeatable: false,
    scoped: false,
  },
  readTemplate: {
    auth: ["session"],
    body: "none",
    fresh: false,
    method: "GET",
    params: ["templateId"],
    path: "/templates/{templateId}",
    query: [],
    repeatable: true,
    scoped: false,
  },
  findTemplates: {
    auth: ["session"],
    body: "none",
    fresh: false,
    method: "GET",
    params: [],
    path: "/templates",
    query: ["limit", "name"],
    repeatable: true,
    scoped: false,
  },
  createApiKey: {
    auth: ["session"],
    body: "json",
    fresh: false,
    method: "POST",
    params: [],
    path: "/api-keys",
    query: [],
    repeatable: false,
    scoped: false,
  },
  findApiKeys: {
    auth: ["session"],
    body: "none",
    fresh: false,
    method: "GET",
    params: [],
    path: "/api-keys",
    query: ["limit", "name"],
    repeatable: true,
    scoped: false,
  },
  deleteApiKey: {
    auth: ["session"],
    body: "none",
    fresh: false,
    method: "DELETE",
    params: ["keyId"],
    path: "/api-keys/{keyId}",
    query: [],
    repeatable: false,
    scoped: false,
  },
  prepareAction: {
    auth: ["session", "authority"],
    body: "json",
    fresh: false,
    method: "POST",
    params: [],
    path: "/ebus/prepare",
    query: [],
    // "Preparing changes nothing and costs nothing."
    repeatable: true,
    scoped: false,
  },
  executeAction: {
    auth: ["session", "authority"],
    body: "json",
    fresh: false,
    method: "POST",
    params: [],
    path: "/ebus/execute",
    query: [],
    repeatable: false,
    scoped: false,
  },
  readNonce: {
    auth: ["none"],
    body: "none",
    fresh: true,
    method: "GET",
    params: [],
    path: "/ebus/nonce",
    query: ["address"],
    repeatable: true,
    scoped: false,
  },
  publicObject: {
    auth: ["none"],
    body: "none",
    fresh: true,
    method: "GET",
    params: ["objectId"],
    path: "/public/objects/{objectId}",
    query: [],
    repeatable: true,
    scoped: false,
  },
  publicObjectsForTemplate: {
    auth: ["none"],
    body: "none",
    fresh: true,
    method: "GET",
    params: [],
    path: "/public/objects",
    query: ["template_id", "limit"],
    repeatable: true,
    scoped: false,
  },
  publicTemplate: {
    auth: ["none"],
    body: "none",
    fresh: true,
    method: "GET",
    params: ["templateId"],
    path: "/public/templates/{templateId}",
    query: [],
    repeatable: true,
    scoped: false,
  },
  // An object's whole public history (owner-update-v1 agreements).
  publicObjectHistory: {
    auth: ["none"],
    body: "none",
    fresh: true,
    method: "GET",
    params: ["objectId"],
    path: "/public/objects/{objectId}/state-changes",
    query: ["limit"],
    repeatable: true,
    scoped: false,
  },
  publicActionLogs: {
    auth: ["none"],
    body: "none",
    fresh: true,
    method: "GET",
    params: [],
    path: "/public/action-logs",
    query: ["account", "id", "limit", "object_id", "order"],
    repeatable: true,
    scoped: false,
  },
  organizationActionLogs: {
    auth: ["session"],
    body: "none",
    fresh: false,
    method: "GET",
    params: [],
    path: "/ebus/action-logs",
    query: ["id", "limit"],
    repeatable: true,
    scoped: false,
  },
} as const satisfies Record<string, OperationSpec>;

export type TenantOperationName = keyof typeof TENANT_OPERATIONS;

export type TenantTransport = {
  bases: WorkspaceBases;
  /** Set inside the standard agreement service after validating its owner authorization. */
  mainnetAgreementWrites?: { organizationId: string };
  /** Optional operation consent is separate from the standard signing grant. */
  mainnetOperationWrites?: { organizationId: string; operation: string; digest: string };
  /** The issuance journal binds each charge to the exact native request body. */
  mainnetDocumentWrite?: {
    operation: "createTemplate" | "executeAction";
    body: string;
  };
  fetch?: typeof fetch;
  limits?: {
    attempts: number;
    backoffMs: readonly number[];
    maxResponseBytes: number;
    timeoutMs: number;
  };
  /** Remaining background time for repeatable reads/preparation. Writes finish under their own timeout. */
  remainingReadTimeMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const DEFAULT_LIMITS = {
  attempts: 3,
  backoffMs: [300, 900],
  maxResponseBytes: 512 * 1024,
  timeoutMs: 20_000,
} as const;

/** The query value that makes a public read fresh. */
export const CACHE_BUSTER = "_cb";

const PARAM_PATTERNS: Record<ParamName, RegExp> = {
  keyId: API_KEY_ID_PATTERN,
  objectId: DUAL_ID_PATTERN,
  organizationId: DUAL_ID_PATTERN,
  templateId: DUAL_ID_PATTERN,
};

const QUERY_PATTERNS: Record<string, RegExp> = {
  account: DUAL_ADDRESS_PATTERN,
  address: DUAL_ADDRESS_PATTERN,
  id: ACTION_ID_PATTERN,
  limit: /^(?:[1-9]|1[0-9]|2[0-5])$/,
  name: /^[a-z0-9-]{1,120}$/,
  object_id: DUAL_ID_PATTERN,
  order: /^(?:asc|desc)$/,
  template_id: DUAL_ID_PATTERN,
};

function misuse(message: string): TenantError {
  // A programming error: refused before anything leaves this process.
  return new TenantError("invalid_request", message, 500);
}

export type TenantCallInput = {
  body?: Record<string, unknown>;
  credential: TenantCredential;
  params?: Partial<Record<ParamName, string>>;
  query?: Record<string, string>;
};

function checkInput(spec: OperationSpec, input: TenantCallInput): void {
  const params = input.params ?? {};
  const query = input.query ?? {};

  for (const name of spec.params) {
    const value = params[name];

    if (typeof value !== "string" || !PARAM_PATTERNS[name].test(value)) {
      throw misuse(`The ${name} of a Dual request is not one Dual issues.`);
    }
  }

  for (const name of Object.keys(params)) {
    if (!(spec.params as readonly string[]).includes(name)) {
      throw misuse(`Unexpected path value ${name}.`);
    }
  }

  for (const [name, value] of Object.entries(query)) {
    const pattern = QUERY_PATTERNS[name];

    if (
      !spec.query.includes(name) ||
      typeof value !== "string" ||
      !pattern ||
      !pattern.test(value)
    ) {
      throw misuse(`Unexpected query value ${name}.`);
    }
  }

  if (spec === TENANT_OPERATIONS.publicObjectsForTemplate && !query.template_id) {
    throw misuse("A public object lookup needs its exact template ID.");
  }

  if (!spec.auth.includes(input.credential.kind)) {
    throw misuse("A Dual request was given the wrong kind of credential.");
  }

  if (
    spec.scoped &&
    (input.credential.kind === "none" ||
      input.credential.organizationId !== params.organizationId)
  ) {
    throw new TenantError(
      "forbidden",
      "That request is for a different organization than this sender's.",
      409,
    );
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

function buildUrl(
  spec: OperationSpec,
  bases: WorkspaceBases,
  input: TenantCallInput,
): URL {
  const base = workspaceNetworkOrigin(bases).replace(/\/+$/, "");
  let pathname = spec.path;

  for (const name of spec.params) {
    pathname = pathname.replace(`{${name}}`, input.params?.[name] ?? "");
  }

  const url = new URL(`${base}${pathname}`);

  for (const [name, value] of Object.entries(input.query ?? {})) {
    url.searchParams.set(name, value);
  }

  if (spec.fresh) {
    url.searchParams.set(
      CACHE_BUSTER,
      `${Date.now().toString(36)}${randomBytes(6).toString("hex")}`,
    );
  }

  const expected = new URL(base);
  const expectedPath = `${expected.pathname.replace(/\/+$/, "")}${pathname}`;

  if (url.origin !== expected.origin || url.pathname !== expectedPath) {
    throw misuse("A Dual request was built for the wrong address.");
  }

  return url;
}

async function readLimited(
  response: Response,
  maxBytes: number,
): Promise<Buffer | null> {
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
      return null;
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

function errorCode(bytes: Buffer): number | null {
  const { json } = parseJson(bytes);

  return typeof json === "object" &&
    json !== null &&
    "code" in json &&
    typeof json.code === "number" &&
    Number.isInteger(json.code)
    ? json.code
    : null;
}

// Known wording of Dual's refusals, most specific first. Dual's message "is
// meant for a person reading a log and may be reworded at any time": a
// message that matches none of these is "unrecognised", never guessed at.
const REFUSAL_WORDING: ReadonlyArray<readonly [RegExp, TenantRefusalReason]> = [
  [/\bnonce\b|action number/, "action_number"],
  [/balance|insufficient|not enough|\bfunds?\b|\bfees?\b/, "balance"],
  [/signature|signer/, "signature"],
  [/not yours|not (?:the|its) owner|\bowner\b|\bowned\b/, "owner"],
  [/template\b.*\bnot (?:allow|permit|enable|support)|action\b.*\bnot (?:allowed|permitted|enabled|supported|defined)/, "template_action"],
  [/supply/, "supply"],
  // Dual answers 401 both for no permission and for an expired credential;
  // only the wording tells them apart.
  [/permission|not allowed|forbidden|not permitted/, "permission"],
  [/expired|revoked|not signed in|api[ -]?key|\btoken\b/, "credential"],
  [/not found|no such|does not exist/, "not_found"],
  [/\bjson\b|malformed|\bparse\b|\bbody\b/, "request"],
  [/custom|\bdata\b|field|attribute|schema|valid/, "data"],
];

/** The label of a refusal's stated reason. Dual's words are not kept. */
export function refusalReason(bytes: Buffer): TenantRefusalReason {
  const { json } = parseJson(bytes);
  const message =
    typeof json === "object" &&
    json !== null &&
    "message" in json &&
    typeof json.message === "string"
      ? json.message.slice(0, 300).toLowerCase()
      : "";

  if (!message.trim()) {
    return "unstated";
  }

  return (
    REFUSAL_WORDING.find(([pattern]) => pattern.test(message))?.[1] ??
    "unrecognised"
  );
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One allowed request to this installation's gateway. */
export async function callTenantDual(
  name: TenantOperationName,
  input: TenantCallInput,
  transport: TenantTransport,
): Promise<TenantOutcome> {
  const spec: OperationSpec = TENANT_OPERATIONS[name];

  checkInput(spec, input);
  if (
    workspaceNetwork(transport.bases) === "mainnet" &&
    !spec.repeatable &&
    (input.credential.kind === "none" ||
      (transport.mainnetOperationWrites ?? transport.mainnetAgreementWrites)?.organizationId !== input.credential.organizationId ||
      (transport.mainnetOperationWrites?.operation === "document_issuance" &&
        (transport.mainnetDocumentWrite?.operation !== name ||
          !input.body || transport.mainnetDocumentWrite.body !== canonicalJson(input.body))))
  ) {
    return { kind: "refused", code: null, status: 403, requestId: null };
  }

  const limits = transport.limits ?? DEFAULT_LIMITS;
  const fetchImpl = transport.fetch ?? globalThis.fetch;
  const sleep = transport.sleep ?? defaultSleep;
  const url = buildUrl(spec, transport.bases, input);
  const headers: Record<string, string> = {
    accept: "application/json",
    "x-request-id": randomUUID(),
  };

  if (spec.fresh) {
    headers["cache-control"] = "no-cache";
  }

  if (input.credential.kind === "session") {
    headers.authorization = `Bearer ${input.credential.token}`;
  } else if (input.credential.kind === "authority") {
    headers["x-api-key"] = input.credential.secret;
  }

  if (spec.body === "json") {
    headers["content-type"] = "application/json";
  }

  const attempts = spec.repeatable ? Math.max(1, limits.attempts) : 1;
  let last: TenantOutcome = {
    code: null,
    kind: spec.repeatable ? "unavailable" : "uncertain",
    requestId: null,
    status: null,
  };

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const remaining = spec.repeatable
      ? transport.remainingReadTimeMs
      : undefined;
    if (attempt > 1) {
      const delay =
        limits.backoffMs[attempt - 2] ??
        limits.backoffMs[limits.backoffMs.length - 1] ??
        500;
      if (remaining && remaining() <= delay) break;
      await sleep(delay);
    }

    const timeoutMs = Math.min(limits.timeoutMs, remaining?.() ?? Infinity);
    if (timeoutMs <= 0) break;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    let bytes: Buffer | null;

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
      last = {
        code: null,
        kind: spec.repeatable ? "unavailable" : "uncertain",
        requestId: null,
        status: null,
      };
      continue;
    } finally {
      clearTimeout(timer);
    }

    const requestId = response.headers.get("x-request-id");
    const status = response.status;

    if (bytes === null) {
      last = {
        code: null,
        kind: spec.repeatable ? "unavailable" : "uncertain",
        requestId,
        status,
      };
      continue;
    }

    if (status >= 200 && status < 300) {
      const parsed = parseJson(bytes);

      if (parsed.valid) {
        return { json: parsed.json, kind: "ok", requestId, status };
      }

      last = {
        code: null,
        kind: spec.repeatable ? "unavailable" : "uncertain",
        requestId,
        status,
      };
      continue;
    }

    const code = errorCode(bytes);
    const reason = refusalReason(bytes);

    if (status === 429) {
      const retryAfterSeconds = parseRetryAfter(
        response.headers.get("retry-after"),
      );

      last = {
        code,
        kind: "rate_limited",
        reason,
        requestId,
        retryAfterSeconds,
        status,
      };

      if (
        spec.repeatable &&
        attempt < attempts &&
        (retryAfterSeconds ?? 1) <= 2
      ) {
        continue;
      }

      return last;
    }

    if (status === 401) {
      return { code, kind: "unauthenticated", reason, requestId, status };
    }

    if (status >= 400 && status < 500 && status !== 408) {
      return { code, kind: "refused", reason, requestId, status };
    }

    if (spec.repeatable) {
      last = { code, kind: "unavailable", requestId, status };
      continue;
    }

    // "We could not take the request safely": nothing was taken.
    if (status === 503 && code === 14) {
      return { code, kind: "unavailable", reason, requestId, status };
    }

    return { code, kind: "uncertain", requestId, status };
  }

  return last;
}
