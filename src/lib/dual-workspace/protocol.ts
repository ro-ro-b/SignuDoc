// Dual workspaces: a sender who signs up here signs up to a NEW Dual
// organization of their own, and lands in a console for it.
//
// The person's identity is a Dual account in the shared network scope (the
// same account works in Dual Console). Identity calls go to Dual's
// production API, which is where accounts, sessions and organizations live
// for every platform. Balances, templates, objects and actions belong to
// one network. Only Sandbox has a faucet.
//
// Nothing here can be pointed at another host by configuration. The two
// origins below are constants; a build run on this machine may swap both for
// a local stand-in (config.ts), and nothing else may.
//
// Nothing about a workspace is a local account. A workspace session is not a
// Better Auth session, never touches public."user", never carries a role,
// and is never matched to a local account by email.

/** Accounts, sessions and organizations: shared across platforms. */
export const DUAL_IDENTITY_ORIGIN = "https://api.dual.network";

export const DUAL_SANDBOX_ORIGIN = "https://api-sandbox.dual.network";
export const DUAL_MAINNET_ORIGIN = "https://api.dual.network";

export type WorkspaceNetwork = "sandbox" | "mainnet";
export type WorkspaceBases = {
  identity: string;
  /** A local stand-in can supply separate origins for the two ledgers. */
  mainnet?: string;
  network?: WorkspaceNetwork;
  sandbox: string;
};

export function workspaceNetwork(bases: WorkspaceBases): WorkspaceNetwork {
  return bases.network ?? "sandbox";
}

export function mainnetWorkspacePilotOrganizationId() {
  if (process.env.SIGNUDOC_MAINNET_PUBLIC_WORKSPACES === "1") return undefined;
  return process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID?.trim();
}

export function pilotAllowsWorkspace(bases: WorkspaceBases, organizationId: string | null) {
  const invited = mainnetWorkspacePilotOrganizationId();
  return workspaceNetwork(bases) !== "mainnet" || !invited || invited === organizationId;
}

export function workspaceNetworkOrigin(bases: WorkspaceBases): string {
  return workspaceNetwork(bases) === "mainnet"
    ? (bases.mainnet ?? DUAL_MAINNET_ORIGIN)
    : bases.sandbox;
}

/** A network switch carries only the configured HTTPS origin. The receiving
 * installation resumes its own session from a first-party navigation. */
export function workspaceSwitchUrl(configured?: string): string | null {
  if (!configured || !URL.canParse(configured)) return null;
  const url = new URL(configured);
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return new URL("/workspace/switch", url.origin).href;
}

/** Where people manage their organization in full, outside this app. */
export const DUAL_CONSOLE_ORIGIN = "https://console.dual.network";

export const DUAL_NETWORK_NAME = "Dual Sandbox";
export const DUAL_NETWORK_HOST = new URL(DUAL_SANDBOX_ORIGIN).host;
/** The unit balances are shown in. Sandbox DUAL has no monetary value. */
export const TEST_CURRENCY = "test DUAL";
/** Balances and fees arrive as integer strings in base units. */
export const DUAL_DECIMALS = 18;

export const DUAL_ID_PATTERN = /^[0-9a-f]{24}$/;
export const DUAL_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
/** An integer amount in base units, as Dual sends it. */
export const BASE_UNITS_PATTERN = /^-?[0-9]{1,78}$/;

export type DualPlane = "identity" | "mainnet" | "network" | "sandbox";

export type WorkspaceErrorCode =
  | "account_exists"
  | "already_active"
  | "claim_in_progress"
  | "code_rejected"
  | "credential_scope"
  | "dual_rate_limited"
  | "dual_refused"
  | "dual_uncertain"
  | "dual_unavailable"
  | "enterprise_required"
  | "email_not_verified"
  | "faucet_amount_changed"
  | "faucet_not_eligible"
  | "faucet_unavailable"
  | "forbidden"
  | "invalid_request"
  | "invite_unusable"
  | "membership_ended"
  | "not_found"
  | "not_ready"
  | "organization_mismatch"
  | "owned_elsewhere"
  | "rate_limited"
  | "readback_mismatch"
  | "session_ended"
  | "session_required"
  | "workspace_off"
  | "wrong_step";

/**
 * A refusal or failure, with the status the route answers and only what is
 * safe to show the person. Never carries a token, a code or Dual's own
 * message text.
 */
export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  readonly detail: Record<string, unknown> | null;

  constructor(
    code: WorkspaceErrorCode,
    message: string,
    status = 409,
    options: {
      detail?: Record<string, unknown> | null;
      retryAfterSeconds?: number | null;
    } = {},
  ) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.detail = options.detail ?? null;
  }
}

/** How long each kind of workspace session may last, in milliseconds. */
export const SESSION_LIMITS = {
  /** A sign-in code was asked for; nothing is held but the email. */
  signInMs: 15 * 60 * 1000,
  /** Signed up, waiting for the code or for "Create organization". */
  onboardingMs: 24 * 60 * 60 * 1000,
  /** A workspace session lasts at most this long after sign-in. */
  activeMs: 7 * 24 * 60 * 60 * 1000,
  /** And ends when it has not been used for this long. */
  idleMs: 12 * 60 * 60 * 1000,
  /** Last use is written at most this often. */
  touchEveryMs: 60 * 1000,
  /** Refresh the access token when it has less than this left. */
  refreshMarginMs: 60 * 1000,
  /** One refresh at a time per session; a lease outlives one request. */
  refreshLeaseMs: 30 * 1000,
  /** When the access token's own expiry cannot be read. */
  assumedAccessMs: 10 * 60 * 1000,
  /** Access tokens last about fifteen minutes; never trust a longer claim. */
  maxAccessMs: 20 * 60 * 1000,
} as const;

/** Dual's faucet: one claim per organization per rolling seven days. */
export const FAUCET_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
