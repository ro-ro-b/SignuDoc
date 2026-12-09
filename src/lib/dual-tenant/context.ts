import { getDb, type DbPool } from "../db/connection.ts";
import {
  readWorkspaceMode,
  type WorkspaceConfig,
} from "../dual-workspace/config.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { createEmailService, type EmailService } from "../services/email.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import type { TenantTransport } from "./client.ts";
import { deriveTenantKey, type TenantKey } from "./crypto.ts";
import { TenantError } from "./protocol.ts";

// Everything tenant sending needs to run, in one place, so that a test can
// give it a database, a stand-in for Dual, an email outbox and a storage
// directory of its own.

export type TenantContext = {
  database: DbPool;
  email: () => EmailService;
  key: TenantKey;
  now: () => number;
  /** Waits between read-backs within one call, in milliseconds. */
  settleDelaysMs: readonly number[];
  sleep: (ms: number) => Promise<void>;
  storage: () => StorageService;
  transport: TenantTransport;
  workspace: WorkspaceContext;
  /** Wall clock cutoff for starting background work. */
  workDeadlineMs?: number;
};

/** Scope a reviewed agreement's changes to this call and its transport. */
export function authorizeMainnetAgreementWrites(context: TenantContext, organizationId: string): TenantContext {
  if (workspaceNetwork(context.transport.bases) !== "mainnet") return context;
  return { ...context, transport: { ...context.transport, mainnetOperationWrites: undefined, mainnetAgreementWrites: { organizationId } } };
}

export function withTenantWorkDeadline(
  context: TenantContext,
  deadlineMs?: number,
): TenantContext {
  if (deadlineMs === undefined) return context;
  return {
    ...context,
    workDeadlineMs: deadlineMs,
    transport: {
      ...context.transport,
      remainingReadTimeMs: () => deadlineMs - context.now(),
    },
  };
}

export function hasTenantWorkTime(context: TenantContext, delayMs = 0): boolean {
  return (
    context.workDeadlineMs === undefined ||
    context.now() + delayMs < context.workDeadlineMs
  );
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

let seams: Partial<
  Pick<
    TenantContext,
    "email" | "now" | "settleDelaysMs" | "sleep" | "storage"
  > & { fetch: typeof fetch }
> = {};

/** For tests: stand-ins for Dual, mail, storage and time. */
export function replaceTenantSeamsForTests(next: typeof seams) {
  seams = next;
}

export function tenantContextFrom(
  config: WorkspaceConfig,
  overrides: Partial<TenantContext> = {},
): TenantContext {
  let email: EmailService | null = null;
  let storage: StorageService | null = null;
  const now = overrides.now ?? seams.now ?? (() => Date.now());
  const sleep = overrides.sleep ?? seams.sleep ?? defaultSleep;
  const database = overrides.database ?? getDb();
  const fetchImpl = seams.fetch;
  const transport: TenantTransport = overrides.transport ?? {
    bases: config.bases,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    sleep,
  };

  return {
    database,
    email:
      overrides.email ??
      seams.email ??
      (() => (email ??= createEmailService())),
    key: overrides.key ?? deriveTenantKey(config.key),
    now,
    settleDelaysMs: overrides.settleDelaysMs ??
      seams.settleDelaysMs ?? [1000, 2000, 3000, 4000, 5000, 5000],
    sleep,
    storage:
      overrides.storage ??
      seams.storage ??
      (() => (storage ??= createStorageService())),
    transport,
    workspace: overrides.workspace ?? {
      config,
      database,
      now,
      sleep,
      transport: {
        bases: config.bases,
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
        sleep,
      },
    },
  };
}

/** The context for this deployment, or null when workspaces are off. */
export function tenantContextOrNull(): TenantContext | null {
  const mode = readWorkspaceMode();

  return mode.state === "on" ? tenantContextFrom(mode.config) : null;
}

export function requireTenantContext(): TenantContext {
  const context = tenantContextOrNull();

  if (!context) {
    throw new TenantError(
      "tenant_off",
      "Sending from a workspace is not available on this site.",
      404,
    );
  }

  return context;
}
