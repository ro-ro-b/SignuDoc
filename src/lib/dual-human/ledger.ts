import { randomBytes } from "node:crypto";

import {
  DUAL_ACTION_ID_PATTERN,
  DUAL_ADDRESS_PATTERN,
  DUAL_OBJECT_ID_PATTERN,
  DUAL_SANDBOX_ORIGIN,
  DualHumanError,
  type DualSnapshot,
  type DualStage,
} from "./protocol.ts";
import {
  customDifferences,
  dualDataHash,
  isPlainObject,
  sameHash,
  sha256Hex,
} from "./snapshot.ts";

// The app's only contact with Dual: three public GETs on one fixed origin.
// It holds no key and no session, sends no POST, and cannot be pointed at
// another host. Writing to Dual is the operator's separate command.
//
//   GET /public/objects/{id}
//   GET /public/templates/{id}
//   GET /public/action-logs?id={action id}&limit=1
//
// Public answers may be served from a cache for up to a minute. Every read
// therefore carries one extra query value that has never been used before
// (DUAL_CACHE_BUSTER), so what is compared is the current state.

export const DUAL_CACHE_BUSTER = "_cb";

export const DUAL_READ_LIMITS = {
  attempts: 3,
  backoffMs: [300, 900],
  maxResponseBytes: 256 * 1024,
  timeoutMs: 15_000,
} as const;

export type DualReadLimits = {
  attempts: number;
  backoffMs: readonly number[];
  maxResponseBytes: number;
  timeoutMs: number;
};

export type DualTransport = {
  fetch?: typeof fetch;
  limits?: DualReadLimits;
  sleep?: (ms: number) => Promise<void>;
};

export type DualRead = { bytes: Buffer; json: unknown };

const ROUTES = {
  actionLog: { path: /^\/public\/action-logs$/, query: ["id", "limit"] },
  object: { path: /^\/public\/objects\/[0-9a-f]{24}$/, query: [] },
  template: { path: /^\/public\/templates\/[0-9a-f]{24}$/, query: [] },
} as const;

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function unreachable(what: string, reason: string): DualHumanError {
  return new DualHumanError(
    "DUAL_UNREACHABLE",
    `Dual could not be read (${what}: ${reason}). Nothing was changed.`,
    503,
  );
}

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
      throw new DualHumanError(
        "DUAL_BAD_RESPONSE",
        "Dual answered with more data than this app accepts.",
        502,
      );
    }

    chunks.push(Buffer.from(value));
  }

  return Buffer.concat(chunks);
}

/**
 * One allowed GET. Redirects are never followed, the whole exchange has a
 * deadline, and a failed read is tried again a bounded number of times,
 * which is safe because a read changes nothing.
 */
async function dualGet(
  route: keyof typeof ROUTES,
  pathname: string,
  query: Record<string, string>,
  what: string,
  transport: DualTransport,
): Promise<DualRead> {
  const allowed = ROUTES[route];
  const url = new URL(pathname, DUAL_SANDBOX_ORIGIN);

  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value);
  }

  url.searchParams.set(
    DUAL_CACHE_BUSTER,
    `${Date.now().toString(36)}${randomBytes(6).toString("hex")}`,
  );

  if (
    !allowed.path.test(pathname) ||
    Object.keys(query).sort().join(",") !==
      [...allowed.query].sort().join(",") ||
    url.origin !== DUAL_SANDBOX_ORIGIN ||
    url.pathname !== pathname
  ) {
    throw new DualHumanError(
      "DUAL_ROUTE_NOT_ALLOWED",
      "That is not a request this app makes to Dual.",
      500,
    );
  }

  const fetchImpl = transport.fetch ?? globalThis.fetch;
  const sleep = transport.sleep ?? defaultSleep;
  const limits = transport.limits ?? DUAL_READ_LIMITS;
  let failure = "no answer";

  for (let attempt = 1; attempt <= limits.attempts; attempt += 1) {
    // A plain, referenced timer: the deadline fires even when nothing else
    // keeps the process busy.
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), limits.timeoutMs);

    try {
      const response = await fetchImpl(url.href, {
        cache: "no-store",
        headers: { accept: "application/json", "cache-control": "no-cache" },
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });

      if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400)
      ) {
        throw new DualHumanError(
          "DUAL_REDIRECT_BLOCKED",
          "Dual answered with a redirect, which this app never follows.",
          502,
        );
      }

      const bytes = await readLimited(response, limits.maxResponseBytes);

      if (response.status === 429 || response.status >= 500) {
        failure = `HTTP ${String(response.status)}`;
      } else if (response.status === 404) {
        throw new DualHumanError(
          "DUAL_NOT_FOUND",
          `Dual has no such ${what}.`,
          409,
        );
      } else if (response.status < 200 || response.status >= 300) {
        throw new DualHumanError(
          "DUAL_HTTP_ERROR",
          `Dual refused to show the ${what} (HTTP ${String(response.status)}).`,
          502,
        );
      } else {
        try {
          return {
            bytes,
            json: JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            ),
          };
        } catch {
          throw new DualHumanError(
            "DUAL_BAD_RESPONSE",
            `Dual's answer for the ${what} is not JSON.`,
            502,
          );
        }
      }
    } catch (error) {
      if (error instanceof DualHumanError) {
        throw error;
      }

      failure = error instanceof Error ? error.name : "network error";
    } finally {
      clearTimeout(deadline);
    }

    if (attempt < limits.attempts) {
      await sleep(
        limits.backoffMs[attempt - 1] ?? limits.backoffMs.at(-1) ?? 0,
      );
    }
  }

  throw unreachable(what, failure);
}

export function readDualObject(
  objectId: string,
  transport: DualTransport = {},
) {
  return dualGet(
    "object",
    `/public/objects/${objectId}`,
    {},
    "object",
    transport,
  );
}

export function readDualTemplate(
  templateId: string,
  transport: DualTransport = {},
) {
  return dualGet(
    "template",
    `/public/templates/${templateId}`,
    {},
    "template",
    transport,
  );
}

/**
 * The public log of one action. Asked for with `id`: the `action_id`
 * parameter is ignored by the service and would return some other action.
 */
export function readDualActionLog(
  actionId: string,
  transport: DualTransport = {},
) {
  return dualGet(
    "actionLog",
    "/public/action-logs",
    { id: actionId, limit: "1" },
    "action log",
    transport,
  );
}

// ---------------------------------------------------------------- pins

/** The operator's pins: which Dual object this agreement is recorded on. */
export type DualPins = {
  mint_action_id: string;
  object_id: string;
  owner: string;
  template_id: string;
};

const PIN_KEYS = ["object_id", "template_id", "owner", "mint_action_id"];

export function parsePins(value: unknown): DualPins {
  const problems: string[] = [];

  if (!isPlainObject(value)) {
    throw new DualHumanError(
      "PINS_INVALID",
      "pins.json must be a JSON object.",
    );
  }

  for (const key of Object.keys(value)) {
    if (!PIN_KEYS.includes(key)) {
      problems.push(`unexpected "${key}"`);
    }
  }

  const text = (key: string, pattern: RegExp, hint: string) => {
    const item = value[key];

    if (typeof item !== "string" || !pattern.test(item)) {
      problems.push(`${key} must be ${hint}`);

      return "";
    }

    return item;
  };
  const pins: DualPins = {
    mint_action_id: text(
      "mint_action_id",
      DUAL_ACTION_ID_PATTERN,
      "the id of the mint action",
    ),
    object_id: text(
      "object_id",
      DUAL_OBJECT_ID_PATTERN,
      "a 24 character lowercase hex id",
    ),
    owner: text(
      "owner",
      DUAL_ADDRESS_PATTERN,
      "a 0x address of 40 hex characters",
    ),
    template_id: text(
      "template_id",
      DUAL_OBJECT_ID_PATTERN,
      "a 24 character lowercase hex id",
    ),
  };

  if (pins.object_id && pins.object_id === pins.template_id) {
    problems.push("object_id and template_id must be different");
  }

  if (problems.length > 0) {
    throw new DualHumanError(
      "PINS_INVALID",
      `pins.json is not usable: ${problems.join("; ")}.`,
    );
  }

  return pins;
}

export function samePins(left: DualPins, right: DualPins): boolean {
  return (
    left.object_id === right.object_id &&
    left.template_id === right.template_id &&
    left.mint_action_id === right.mint_action_id &&
    sameAddress(left.owner, right.owner)
  );
}

export function sameAddress(left: unknown, right: unknown): boolean {
  return (
    typeof left === "string" &&
    typeof right === "string" &&
    DUAL_ADDRESS_PATTERN.test(left) &&
    DUAL_ADDRESS_PATTERN.test(right) &&
    left.toLowerCase() === right.toLowerCase()
  );
}

// ---------------------------------------------------------------- checks

/** Identity of the public object: the pinned object, template and owner. */
export function objectIdentityProblems(
  object: unknown,
  pins: DualPins,
): string[] {
  if (!isPlainObject(object)) {
    return ["the object answer is not a JSON object"];
  }

  const problems: string[] = [];

  if (object.id !== pins.object_id) {
    problems.push("id is not the pinned object id");
  }

  if (object.template_id !== pins.template_id) {
    problems.push("template_id is not the pinned template id");
  }

  if (!sameAddress(object.owner, pins.owner)) {
    problems.push("owner is not the pinned owner");
  }

  if (!isPlainObject(object.custom)) {
    problems.push("custom is missing");
  }

  return problems;
}

/**
 * Finds the one log entry for the action without assuming the name of the
 * list wrapper: a bare entry, a bare array, or an object with one array.
 * The entry must carry the id that was asked for.
 */
export function extractLogEntry(
  json: unknown,
  actionId: string,
): { entry: Record<string, unknown> | null; reason: string | null } {
  let entries: unknown[] | null = null;

  if (Array.isArray(json)) {
    entries = json;
  } else if (isPlainObject(json) && json.id === actionId) {
    entries = [json];
  } else if (isPlainObject(json)) {
    const lists = Object.values(json).filter(Array.isArray);

    entries = lists.length === 1 ? (lists[0] as unknown[]) : null;
  }

  if (!entries) {
    return { entry: null, reason: "no single list of entries in the answer" };
  }

  if (entries.length !== 1) {
    return {
      entry: null,
      reason: `expected one entry, got ${String(entries.length)}`,
    };
  }

  const [entry] = entries;

  if (!isPlainObject(entry) || entry.id !== actionId) {
    return { entry: null, reason: "the returned entry has a different id" };
  }

  return { entry, reason: null };
}

export type ActionLogFacts = {
  action_id: string;
  data_hash: string | null;
  next_state_hash: string | null;
  prev_state_hash: string | null;
  state_change_id: string | null;
  status: string | null;
};

const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** Checks a native action log entry against what the stage must have produced. */
export function actionLogProblems(
  entry: Record<string, unknown>,
  expected: {
    actionId: string;
    dataHash: string;
    pins: DualPins;
    /** next_state_hash of the stage before, when it is on file. */
    previousNextStateHash?: string | null;
    stage: DualStage;
  },
): { facts: ActionLogFacts; problems: string[] } {
  const problems: string[] = [];
  const params = isPlainObject(entry.params) ? entry.params : {};
  const facts: ActionLogFacts = {
    action_id: expected.actionId,
    data_hash: text(params.data_hash),
    next_state_hash: null,
    prev_state_hash: null,
    state_change_id: null,
    status: text(entry.status),
  };

  if (entry.status !== "completed") {
    problems.push(
      `status is ${JSON.stringify(entry.status ?? null)}, not "completed"`,
    );
  }

  if (!sameHash(params.data_hash, expected.dataHash)) {
    problems.push("params.data_hash is not the hash of this stage's snapshot");
  }

  if (expected.stage === "issued") {
    // What a mint states about itself, checked when it is stated.
    if (
      params.template_id !== undefined &&
      params.template_id !== expected.pins.template_id
    ) {
      problems.push("the mint names a different template");
    }

    if (
      params.to !== undefined &&
      !sameAddress(params.to, expected.pins.owner)
    ) {
      problems.push("the mint went to a different owner");
    }

    if (params.num !== undefined && Number(params.num) !== 1) {
      problems.push("the mint made more than one object");
    }
  } else if (params.id !== undefined && params.id !== expected.pins.object_id) {
    problems.push("the update names a different object");
  }

  const affected = Array.isArray(entry.affected_objects)
    ? entry.affected_objects
    : null;
  const [object] = affected ?? [];

  if (!affected || affected.length !== 1 || !isPlainObject(object)) {
    problems.push("affected_objects must list exactly one object");
  } else {
    facts.state_change_id = text(object.state_change_id);
    facts.prev_state_hash = text(object.prev_state_hash);
    facts.next_state_hash = text(object.next_state_hash);

    if (object.id !== expected.pins.object_id) {
      problems.push("the affected object is not the pinned object");
    }

    if (object.template_id !== expected.pins.template_id) {
      problems.push(
        "the affected object's template is not the pinned template",
      );
    }

    if (!facts.state_change_id) {
      problems.push("state_change_id is missing");
    }

    if (!facts.next_state_hash) {
      problems.push("next_state_hash is missing");
    }

    // A mint has no earlier state. Every update names one, changes it, and
    // continues from where the stage before left the object.
    if (expected.stage !== "issued") {
      if (!facts.prev_state_hash) {
        problems.push("prev_state_hash is missing");
      } else if (facts.prev_state_hash === facts.next_state_hash) {
        problems.push("prev_state_hash equals next_state_hash");
      } else if (
        expected.previousNextStateHash &&
        facts.prev_state_hash !== expected.previousNextStateHash
      ) {
        problems.push(
          "prev_state_hash does not continue from the stage before",
        );
      }
    }
  }

  return { facts, problems };
}

export type StageReconciliation = {
  captures: { actionLog?: Buffer; object?: Buffer; template?: Buffer };
  facts: {
    action: ActionLogFacts | null;
    action_log_sha256: string | null;
    data_hash: string;
    object_sha256: string | null;
    template_sha256: string | null;
  };
  /** Which snapshot the object holds, when it is not this stage's. */
  objectState: "other" | "this_stage" | "unread";
  ok: boolean;
  problems: string[];
};

/**
 * Reads the public object, template and action log, and says whether Dual
 * shows exactly this stage: the pinned object and template, held by the
 * pinned owner, with `custom` equal to the stage's snapshot, written by the
 * named action. Read-only. A stage is "provider-confirmed" only when this
 * returns ok.
 */
export async function reconcileStage(
  expected: {
    actionId: string;
    pins: DualPins;
    previousNextStateHash?: string | null;
    snapshot: DualSnapshot;
    stage: DualStage;
  },
  transport: DualTransport = {},
): Promise<StageReconciliation> {
  const dataHash = dualDataHash(expected.snapshot);
  const result: StageReconciliation = {
    captures: {},
    facts: {
      action: null,
      action_log_sha256: null,
      data_hash: dataHash,
      object_sha256: null,
      template_sha256: null,
    },
    objectState: "unread",
    ok: false,
    problems: [],
  };
  const object = await readDualObject(expected.pins.object_id, transport);

  result.captures.object = object.bytes;
  result.facts.object_sha256 = sha256Hex(object.bytes);

  const identity = objectIdentityProblems(object.json, expected.pins);

  if (identity.length > 0) {
    result.objectState = "other";
    result.problems.push(...identity.map((problem) => `object: ${problem}`));

    return result;
  }

  const differences = customDifferences(
    (object.json as Record<string, unknown>).custom,
    expected.snapshot,
  );

  if (differences.length > 0) {
    result.objectState = "other";
    result.problems.push(
      `object: custom is not the ${expected.stage} snapshot (${differences.join(", ")})`,
    );

    return result;
  }

  result.objectState = "this_stage";

  const template = await readDualTemplate(expected.pins.template_id, transport);

  result.captures.template = template.bytes;
  result.facts.template_sha256 = sha256Hex(template.bytes);

  if (
    !isPlainObject(template.json) ||
    template.json.id !== expected.pins.template_id
  ) {
    result.problems.push("template: it is not the pinned template");
  }

  const log = await readDualActionLog(expected.actionId, transport);
  const { entry, reason } = extractLogEntry(log.json, expected.actionId);

  result.captures.actionLog = log.bytes;
  result.facts.action_log_sha256 = sha256Hex(log.bytes);

  if (!entry) {
    result.problems.push(`action log: ${reason ?? "not found"}`);
  } else {
    const check = actionLogProblems(entry, {
      actionId: expected.actionId,
      dataHash,
      pins: expected.pins,
      previousNextStateHash: expected.previousNextStateHash,
      stage: expected.stage,
    });

    result.facts.action = check.facts;
    result.problems.push(
      ...check.problems.map((problem) => `action log: ${problem}`),
    );
  }

  result.ok = result.problems.length === 0;

  return result;
}
