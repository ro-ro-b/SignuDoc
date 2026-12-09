import { guardEnterpriseMember } from "./enterprise.ts";
import { confirmMembership } from "./members.ts";
import { randomBytes } from "node:crypto";

import { emailSchema } from "../schemas/common.ts";
import { callDual, type DualOutcome } from "./client.ts";
import { consolePasswordProblem } from "./console-password.ts";
import {
  accessTokenExpiry,
  accessTokenOrganization,
  hasAcceptedOwnerMembership,
  parseAccount,
  parseCreated,
  parseLogin,
  parseOrganization,
  parseOrganizationList,
  parseRole,
  parseSwitch,
  type DualAccount,
  type DualOrganization,
} from "./contract.ts";
import { logRef, randomId } from "./crypto.ts";
import { DUAL_ID_PATTERN, SESSION_LIMITS, WorkspaceError, pilotAllowsWorkspace, workspaceNetwork } from "./protocol.ts";
import { logSignInFailure } from "./signin-diagnostics.ts";
import {
  accountCredential,
  createSession,
  endSession,
  freshAccess,
  loadSession,
  MEMBER_CHOICES_MAX,
  saveSession,
  type LoadedSession,
  type MemberChoice,
  type WorkspaceContext,
} from "./session.ts";
import {
  bindProvedOrganization,
  markActive,
  markDispatched,
  readActiveWorkspacesByOrganization,
  readWorkspace,
  readWorkspaceByWallet,
  recordIntent,
  setWorkspaceStatus,
  type WorkspaceRow,
} from "./store.ts";

// Signing up, confirming the email, creating the organization, and signing
// back in. One flow, resumable after a refresh or a restart, because every
// step is decided from the server's record and Dual's answers, never from
// what the page remembers.
//
//   sign up      POST /organizations/wallets (no organization_id): a Dual
//                account in the network scope, and a session; Dual emails
//                its own confirmation code. SignuDoc sends nothing.
//   confirm      POST /auth/verify, a fresh token, then GET /wallets/me must
//                say email_verified.
//   create       only when the person presses "Create organization":
//                memberships first (GET /organizations), the intent and its
//                domain recorded, then POST /organizations exactly once.
//   activate     POST /organizations/switch, then read back as the switched
//                session: the account, and the organization with its owner.
//   sign in      POST /auth/otp and POST /auth/login with the code; the
//                account's workspace is found by the Dual account id, never
//                by email, and switched into the same way.
//   teammate     a sign-in that owns no workspace here: the workspaces it
//                joined (members.ts), by exact organization id, proved with
//                Dual before they are used.
//
// New organisations use the domain stored before the creation request.
// For an existing organisation, the owner's explicit connection, fresh
// Dual proof and the installation's connection policy control local binding.

export type WorkspaceView =
  | { step: "start" }
  | {
      createsWorkspace: boolean;
      email: string;
      organizationName: string | null;
      step: "sign-in-code";
    }
  | {
      /** A new sign-up that agreed to creation: the code also creates it. */
      createsWorkspace: boolean;
      email: string;
      organizationName: string | null;
      step: "verify";
    }
  | {
      email: string;
      organizationName: string | null;
      problem: string | null;
      step: "create";
    }
  | {
      email: string;
      organizationName: string;
      problem: string | null;
      step: "checking";
    }
  | { email: string; ownedName: string | null; step: "owned-elsewhere" }
  | {
      email: string;
      organizations: Array<{
        id: string;
        name: string;
        connection: "available" | "not-invited" | "unavailable";
      }>;
      step: "connect-organization";
    }
  /** Signed in, and a member of more than one workspace here: a session-bound
   * position plus the organization identifier, so duplicate names are never
   * indistinguishable. The position—not the identifier—is submitted back. */
  | {
      choices: Array<{ organizationId: string; name: string; position?: number }>;
      email: string;
      step: "choose";
    }
  | { step: "enterprise" }
  | { organization: { id: string; name: string }; step: "active" };

export type FlowResult = {
  /** The session the browser should hold now, or null to clear its cookie. */
  session: LoadedSession | null;
  view: WorkspaceView;
};

const NAME_MIN = 2;
const NAME_MAX = 80;
const CODE_PATTERN = /^[A-Za-z0-9]{4,12}$/;

/** "  Acme   Studio " -> "Acme Studio", or null when it will not do. */
export function normalizeOrganizationName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const name = value.normalize("NFC").replace(/\s+/g, " ").trim();

  // No control characters, and no angle brackets: it is shown in Dual
  // Console and in public links as well as here.
  if (
    name.length < NAME_MIN ||
    name.length > NAME_MAX ||
    /[\u0000-\u001f\u007f<>]/.test(name)
  ) {
    return null;
  }

  return name;
}

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const result = emailSchema.safeParse(value);

  return result.success ? result.data : null;
}

export function normalizeCode(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const code = value.replace(/[\s-]/g, "");

  return CODE_PATTERN.test(code) ? code : null;
}

/**
 * The same mailbox, as Dual's account lookup sees it: case-insensitive,
 * and for consumer Gmail without dots or a +tag in the local part.
 */
export function sameMailbox(a: string, b: string): boolean {
  const canonical = (email: string) => {
    const lower = email.trim().toLowerCase();
    const at = lower.lastIndexOf("@");

    if (at <= 0) {
      return lower;
    }

    let local = lower.slice(0, at);
    let domain = lower.slice(at + 1);

    if (domain === "gmail.com" || domain === "googlemail.com") {
      domain = "gmail.com";
      local = local.split("+")[0]?.replaceAll(".", "") ?? local;
    }

    return `${local}@${domain}`;
  };

  return canonical(a) === canonical(b);
}

/** The domain name a new organization is created with: "acme-studio-1f2e3d4c.<suffix>". */
export function workspaceFqdn(
  name: string,
  suffix: string,
  random: Buffer = randomBytes(4),
): string {
  const slug =
    name
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "workspace";

  return `${slug}-${random.toString("hex")}.${suffix}`;
}

function sameFqdn(a: string | null, b: string | null): boolean {
  return (
    a !== null &&
    b !== null &&
    a.trim().toLowerCase().replace(/\.$/, "") ===
      b.trim().toLowerCase().replace(/\.$/, "")
  );
}

export function dualFailure(
  outcome: Exclude<DualOutcome, { kind: "ok" }>,
  what: string,
) {
  switch (outcome.kind) {
    case "rate_limited":
      return new WorkspaceError(
        "dual_rate_limited",
        `Dual is getting too many requests right now, so it did not ${what}. Wait a moment and try again.`,
        429,
        { retryAfterSeconds: outcome.retryAfterSeconds },
      );
    case "unavailable":
      return new WorkspaceError(
        "dual_unavailable",
        `Dual could not be reached, so it did not ${what}. Try again in a moment.`,
        503,
      );
    case "uncertain":
      return new WorkspaceError(
        "dual_uncertain",
        `Dual did not confirm whether it could ${what}.`,
        502,
      );
    case "unauthenticated":
      return new WorkspaceError(
        "session_ended",
        "Dual did not accept this session. Sign in again with a code.",
        401,
      );
    default:
      return new WorkspaceError("dual_refused", `Dual did not ${what}.`, 502, {
        detail: { status: outcome.status },
      });
  }
}

function sessionRequired(): WorkspaceError {
  return new WorkspaceError(
    "session_required",
    "Start again: this sign-in has expired or was opened in another browser.",
    401,
  );
}

function wrongStep(): WorkspaceError {
  return new WorkspaceError(
    "wrong_step",
    "That step is already done or not reached yet. Reload the page to carry on.",
    409,
  );
}

/**
 * A new sign-up made here, with the organization's name and the person's
 * agreement to create it once their email is verified.
 */
function hasCreationIntent(session: LoadedSession): boolean {
  return (
    session.secrets.creationConsentAt !== null &&
    session.secrets.organizationName !== null
  );
}

/** What the page should show for this session, from the server's record. */
export async function viewFor(
  context: WorkspaceContext,
  session: LoadedSession | null,
): Promise<WorkspaceView> {
  if (!session) {
    return { step: "start" };
  }

  const { email } = session.secrets;

  switch (session.row.stage) {
    case "sign_in":
      return {
        // A new sign-up confirming its address with a sign-in code.
        createsWorkspace:
          hasCreationIntent(session) && session.row.walletId !== null,
        email,
        organizationName: session.secrets.organizationName,
        step: "sign-in-code",
      };
    case "verify":
      return {
        createsWorkspace: hasCreationIntent(session),
        email,
        organizationName: session.secrets.organizationName,
        step: "verify",
      };
    case "active": {
      const workspace = session.row.workspaceId
        ? await readWorkspace(context.database, session.row.workspaceId)
        : null;

      if (!workspace?.organizationId || workspace.status !== "active") {
        return { step: "start" };
      }

      if (!pilotAllowsWorkspace(context.config.bases, workspace.organizationId)) {
        return { email, organizations: [], step: "connect-organization" };
      }

      if (workspace.enterprisePolicy != null && session.row.role === "member") {
        try {
          const bound = { ...workspace, organizationId: workspace.organizationId };
          const member = await confirmMembership(context, session, bound);
          await guardEnterpriseMember(context, bound, member);
        } catch (error) {
          if (error instanceof WorkspaceError &&
              (error.code === "enterprise_required" || error.code === "dual_unavailable")) {
            return { step: "enterprise" };
          }
          throw error;
        }
      }
      return {
        organization: {
          id: workspace.organizationId,
          name: workspace.organizationName,
        },
        step: "active",
      };
    }
    default: {
      if (session.secrets.memberChoices) {
        const choices = session.secrets.memberChoices.flatMap((choice, position) => {
          if (!pilotAllowsWorkspace(context.config.bases, choice.organizationId)) return [];
          return [{ organizationId: choice.organizationId, name: choice.name, position }];
        });
        if (choices.length) {
          // Preserve original positions in sealed choices if pilot eligibility changed.
          const visible = choices.length === session.secrets.memberChoices.length
            ? choices.map(({ organizationId, name }) => ({ organizationId, name }))
            : choices;
          return { choices: visible, email, step: "choose" };
        }
      }

      const workspace = session.row.walletId
        ? await readWorkspaceByWallet(context.database, session.row.walletId)
        : null;

      if (workspace?.status === "dispatched") {
        return {
          email,
          organizationName: workspace.organizationName,
          problem: workspace.lastProblem,
          step: "checking",
        };
      }

      if (workspace?.status === "conflict" || session.secrets.ownedElsewhere) {
        if (
          workspaceNetwork(context.config.bases) === "mainnet" ||
          allowSandboxOrganizationConnection(context)
        ) {
          const fresh = await freshAccess(context, session);
          return (await ownedElsewhere(context, fresh, await listOwned(context, fresh), workspace)).view;
        }
        return { email, ownedName: session.secrets.ownedElsewhere, step: "owned-elsewhere" };
      }

      if (!pilotAllowsWorkspace(context.config.bases, null)) {
        return { email, organizations: [], step: "connect-organization" };
      }

      return {
        email,
        organizationName:
          session.secrets.organizationName ??
          workspace?.organizationName ??
          null,
        problem: workspace?.status === "failed" ? workspace.lastProblem : null,
        step: "create",
      };
    }
  }
}

export async function readView(
  context: WorkspaceContext,
  token: string | null,
): Promise<FlowResult> {
  const session = await loadSession(context, token);
  const view = await viewFor(context, session);

  // An "active" session whose workspace is gone (or was never bound)
  // starts over.
  if (session && view.step === "start") {
    await endSession(context, session, { signOutAtDual: true });
    return { session: null, view };
  }

  return { session, view };
}

/**
 * An in-progress sign-in in this browser gives way to a new one. Returns
 * the email and organization name it had, so the next step can offer them.
 */
type Abandoned = {
  /** A sign-up's unused consent to creation, and the account it registered. */
  consent: { at: number; walletId: string } | null;
  email: string;
  organizationName: string | null;
};

async function abandonInProgress(
  context: WorkspaceContext,
  token: string | null,
): Promise<Abandoned | null> {
  const existing = await loadSession(context, token);

  if (!existing) {
    return null;
  }

  if (existing.row.stage === "active") {
    throw new WorkspaceError(
      "already_active",
      "You are already signed in to a workspace. Sign out first to use another account.",
      409,
    );
  }

  await endSession(context, existing, { signOutAtDual: true });

  const { creationConsentAt } = existing.secrets;
  const { stage, walletId } = existing.row;

  return {
    consent:
      (stage === "verify" || stage === "sign_in") &&
      hasCreationIntent(existing) &&
      creationConsentAt !== null &&
      walletId !== null
        ? { at: creationConsentAt, walletId }
        : null,
    email: existing.secrets.email,
    organizationName: existing.secrets.organizationName,
  };
}

function allowSandboxOrganizationConnection(context: WorkspaceContext) {
  return (
    context.config.sandboxOrganizationConnection === true &&
    workspaceNetwork(context.config.bases) === "sandbox" &&
    workspaceNetwork(context.transport.bases) === "sandbox"
  );
}

function sameAddress(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

async function readAccount(
  context: WorkspaceContext,
  session: LoadedSession,
  credential: { kind: "access"; organizationId: string | null; token: string },
): Promise<DualAccount> {
  const outcome = await callDual(
    "readAccount",
    { credential },
    context.transport,
  );

  if (outcome.kind !== "ok") {
    throw dualFailure(outcome, "show your account");
  }

  const account = parseAccount(outcome.json);

  if (account.id !== session.row.walletId) {
    throw new WorkspaceError(
      "readback_mismatch",
      "Dual answered for a different account than this session's. Nothing was changed.",
      502,
    );
  }

  if (account.disabled) {
    throw new WorkspaceError(
      "dual_refused",
      "Dual says this account is switched off.",
      403,
    );
  }

  return account;
}

/** Every organization this account owns, from its memberships. */
async function listOwned(
  context: WorkspaceContext,
  session: LoadedSession,
): Promise<DualOrganization[]> {
  const walletId = session.row.walletId;
  if (!walletId) return [];

  const allowOwnerMembership = workspaceNetwork(context.config.bases) === "mainnet";
  const owned: DualOrganization[] = [];
  let next: string | null = null;

  for (let page = 0; page < 4; page += 1) {
    const outcome = await callDual(
      "listMemberships",
      {
        credential: accountCredential(session),
        query: { limit: "25", role_name: "owner", ...(next ? { next } : {}) },
      },
      context.transport,
    );

    if (outcome.kind !== "ok") {
      throw dualFailure(outcome, "list your organizations");
    }

    const list = parseOrganizationList(outcome.json);

    owned.push(
      ...list.organizations.filter(
        (organization) =>
          organization.ownerId === walletId ||
          (allowOwnerMembership && organization.ownerId === null &&
            hasAcceptedOwnerMembership(organization, walletId)),
      ),
    );

    next = list.next;

    if (!next) {
      break;
    }
  }

  return owned;
}

function proveListedOwnership(
  context: WorkspaceContext,
  organization: DualOrganization,
  walletId: string,
  fqdn: string,
): string | null {
  return proveOwnership(
    organization,
    walletId,
    fqdn,
    workspaceNetwork(context.config.bases) === "mainnet" &&
      hasAcceptedOwnerMembership(organization, walletId),
  );
}

function proveOwnership(
  organization: DualOrganization,
  walletId: string,
  fqdn: string,
  ownerProvedIndependently: boolean,
): string | null {
  if (
    organization.ownerId !== walletId &&
    !(organization.ownerId === null && ownerProvedIndependently)
  ) {
    return "Dual does not list this account as the organization's owner.";
  }

  if (!sameFqdn(organization.fqdn, fqdn)) {
    return "The organization's domain is not the one this workspace asked Dual for.";
  }

  if (organization.members !== null && !hasAcceptedOwnerMembership(organization, walletId)) {
    return "Dual does not list this account as an accepted owner.";
  }

  return null;
}

/**
 * Switches the session into the workspace's organization and reads both
 * back as the switched session. Only then is the workspace bound and the
 * session active.
 */
async function activate(
  context: WorkspaceContext,
  start: LoadedSession,
  workspace: Pick<WorkspaceRow, "id" | "fqdn" | "walletId" | "walletAddress" | "organizationId">,
  organizationId: string,
  options: { connectExisting?: boolean; verifyOwnerRole?: boolean } = {},
): Promise<FlowResult> {
  let session = await freshAccess(context, start);
  if (!pilotAllowsWorkspace(context.config.bases, organizationId)) {
    return ownedElsewhere(context, session, await listOwned(context, session));
  }
  const walletId = session.row.walletId;

  if (!walletId || workspace.walletId !== walletId) {
    throw sessionRequired();
  }

  if (workspace.organizationId && workspace.organizationId !== organizationId) {
    throw new WorkspaceError(
      "readback_mismatch",
      "This workspace already belongs to another organization.",
      409,
    );
  }

  // 1. Memberships: an organization this account owns, with this domain.
  const listed = (await listOwned(context, session)).find(
    (organization) => organization.id === organizationId,
  );

  if (!listed) {
    throw new WorkspaceError(
      "readback_mismatch",
      "Dual does not list this organization as yours yet. Try again in a moment.",
      502,
    );
  }

  const listedProblem = proveListedOwnership(context, listed, walletId, workspace.fqdn);

  if (listedProblem) {
    throw new WorkspaceError("readback_mismatch", listedProblem, 409);
  }

  // 2. Switch: a new access token for this organization. The refresh token
  // carries the organization from now on.
  const switched = await callDual(
    "switchOrganization",
    {
      body: { id: organizationId },
      credential: accountCredential(session),
    },
    context.transport,
  );

  if (switched.kind !== "ok") {
    throw dualFailure(switched, "switch into your organization");
  }

  const { accessToken, organization: switchedTo } = parseSwitch(switched.json);
  const tokenOrg = accessTokenOrganization(accessToken);

  if (
    switchedTo.id !== organizationId ||
    (tokenOrg !== null && tokenOrg !== organizationId) ||
    (switchedTo.ownerId !== null && switchedTo.ownerId !== walletId)
  ) {
    throw new WorkspaceError(
      "readback_mismatch",
      "Dual switched to a different organization than the one asked for. Nothing was used.",
      502,
    );
  }

  const scoped = {
    kind: "access" as const,
    organizationId,
    token: accessToken,
  };

  // 3. Read back as the switched session: who this is, and what it owns.
  const account = await readAccount(context, session, scoped);
  if (options.connectExisting && !account.emailVerified) {
    throw new WorkspaceError("email_not_verified", "Confirm your Dual account email before connecting an organization.", 403);
  }
  if (options.connectExisting && allowSandboxOrganizationConnection(context) && !account.activated) {
    throw new WorkspaceError("forbidden", "Activate your Dual account before connecting an organization.", 403);
  }
  const knownAddress = workspace.walletAddress ?? session.secrets.walletAddress;

  if (
    knownAddress &&
    account.address.toLowerCase() !== knownAddress.toLowerCase()
  ) {
    throw new WorkspaceError(
      "readback_mismatch",
      "Dual reports a different address for this account than before. Nothing was used.",
      502,
    );
  }

  const read = await callDual(
    "readOrganization",
    { credential: scoped, params: { organizationId } },
    context.transport,
  );

  if (read.kind !== "ok") {
    throw dualFailure(read, "show your organization");
  }

  const organization = parseOrganization(read.json);
  if (organization.id !== organizationId) {
    throw new WorkspaceError("readback_mismatch", "Dual answered for a different organization.", 502);
  }

  const mainnet = workspaceNetwork(context.config.bases) === "mainnet";
  const missingMainnetOwnerId = mainnet && (listed.ownerId === null || organization.ownerId === null);
  if (missingMainnetOwnerId && (!account.activated || !account.emailVerified)) {
    throw new WorkspaceError(
      "readback_mismatch",
      "Dual did not confirm an active and verified account for this workspace.",
      502,
    );
  }

  if (options.verifyOwnerRole || mainnet) {
    const role = await callDual(
      "readMyRole",
      { credential: scoped, params: { organizationId } },
      context.transport,
    );

    if (role.kind !== "ok") {
      throw dualFailure(role, "confirm your workspace owner role");
    }

    if (parseRole(role.json).name !== "owner") {
      throw new WorkspaceError(
        "readback_mismatch",
        "Dual did not confirm the owner role for this workspace. Nothing was used.",
        502,
      );
    }
  }

  // On Mainnet, the exact scoped role above provides the owner proof
  // when the organization omits owner_id.
  const readProblem = proveOwnership(organization, walletId, workspace.fqdn, mainnet);
  if (readProblem) {
    throw new WorkspaceError("readback_mismatch", readProblem, 502);
  }

  const now = context.now();
  const binding = {
    now,
    organizationId,
    organizationName: organization.name,
    walletAddress: account.address,
  };
  const active = options.connectExisting
    ? await bindProvedOrganization(context.database, { ...binding, fqdn: workspace.fqdn, walletId, id: workspace.id })
    : await markActive(context.database, workspace.id, binding);

  if (!active) {
    throw new WorkspaceError(
      "readback_mismatch",
      "This workspace could not be bound to that organization.",
      409,
    );
  }

  session = await saveSession(context, session, {
    accessExpiresAt: accessTokenExpiry(accessToken, now, {
      assumedMs: SESSION_LIMITS.assumedAccessMs,
      maxMs: SESSION_LIMITS.maxAccessMs,
    }),
    accessOrgId: organizationId,
    role: "owner",
    secrets: {
      accessToken,
      memberChoices: null,
      organizationName: null,
      walletAddress: account.address,
    },
    stage: "active",
    workspaceId: active.id,
  });

  return {
    session,
    view: {
      organization: { id: organizationId, name: organization.name },
      step: "active",
    },
  };
}

/**
 * Remember an existing organisation so a refresh shows the same choice.
 * A subsequent owner confirmation and fresh Dual proof may bind it locally.
 */
async function ownedElsewhere(
  context: WorkspaceContext,
  session: LoadedSession,
  owned: DualOrganization[],
  existing?: WorkspaceRow | null,
): Promise<FlowResult> {
  const name = owned[0]?.name ?? null;
  const saved =
    session.secrets.ownedElsewhere === name
      ? session
      : await saveSession(context, session, {
          secrets: { ownedElsewhere: name },
        });

  if (
    saved.row.walletId &&
    (workspaceNetwork(context.config.bases) === "mainnet" ||
      allowSandboxOrganizationConnection(context))
  ) {
    const workspace = existing === undefined ? await readWorkspaceByWallet(context.database, saved.row.walletId) : existing;
    return { session: saved, view: organizationConnectionView(context, saved, owned, workspace) };
  }

  return { session: saved, view: { email: saved.secrets.email, ownedName: name, step: "owned-elsewhere" } };
}

function organizationConnectionView(
  context: WorkspaceContext,
  session: LoadedSession,
  owned: DualOrganization[],
  workspace: WorkspaceRow | null,
): WorkspaceView {
  const walletId = session.row.walletId;
  return {
    email: session.secrets.email,
    step: "connect-organization",
    organizations: owned.map((org) => {
      const identity = { id: org.id, name: org.name };
      if (!pilotAllowsWorkspace(context.config.bases, org.id)) {
        return { ...identity, connection: "not-invited" };
      }
      if (!walletId || !org.fqdn || proveListedOwnership(context, org, walletId, org.fqdn) ||
          workspace?.status === "dispatched" ||
          (workspace?.organizationId && workspace.organizationId !== org.id)) {
        return { ...identity, connection: "unavailable" };
      }
      return { ...identity, connection: "available" };
    }),
  };
}

/** Connect a shared Dual identity to its own, newly installed Mainnet workspace. */
export async function connectExistingMainnetOrganization(
  context: WorkspaceContext,
  token: string | null,
  input: { organizationId: unknown; confirm: unknown },
): Promise<FlowResult> {
  if (workspaceNetwork(context.config.bases) !== "mainnet") {
    throw new WorkspaceError("not_found", "This installation uses Dual Sandbox.", 404);
  }
  return bindExistingOrganization(context, token, input);
}

export function connectExistingOrganization(
  context: WorkspaceContext,
  token: string | null,
  input: { organizationId: unknown; confirm: unknown },
): Promise<FlowResult> {
  if (allowSandboxOrganizationConnection(context)) {
    return bindExistingOrganization(context, token, input);
  }
  return connectExistingMainnetOrganization(context, token, input);
}

async function bindExistingOrganization(
  context: WorkspaceContext,
  token: string | null,
  input: { organizationId: unknown; confirm: unknown },
): Promise<FlowResult> {
  const current = await loadSession(context, token);
  if (!current?.row.walletId) throw sessionRequired();
  if (current.row.stage !== "create" || !current.secrets.ownedElsewhere) throw wrongStep();
  if (input.confirm !== true || typeof input.organizationId !== "string" || !DUAL_ID_PATTERN.test(input.organizationId)) {
    throw new WorkspaceError("invalid_request", "Choose and confirm the organization you own.", 400);
  }
  if (!pilotAllowsWorkspace(context.config.bases, input.organizationId)) {
    throw new WorkspaceError("forbidden", "This organization hasn’t been invited to the Mainnet pilot.", 403);
  }
  const session = await freshAccess(context, current);
  const org = (await listOwned(context, session)).find(({id}) => id === input.organizationId);
  const walletId = current.row.walletId;
  if (!org?.fqdn || proveListedOwnership(context, org, walletId, org.fqdn)) {
    throw new WorkspaceError("forbidden", "Dual could not confirm ownership of the selected organization.", 403);
  }
  const existing = await readWorkspaceByWallet(context.database, walletId);
  if (existing?.status === "dispatched" || (existing?.organizationId && existing.organizationId !== org.id)) {
    throw new WorkspaceError("readback_mismatch", "This account already has a different workspace or an organisation is still being created.", 409);
  }
  return activate(context, session, {
    id: existing?.id ?? randomId("ws"),
    fqdn: org.fqdn,
    organizationId: org.id,
    walletAddress: session.secrets.walletAddress,
    walletId,
  }, org.id, { connectExisting: true, verifyOwnerRole: true });
}

/**
 * After a creation whose answer was lost, or a 409: is there an organization
 * this account owns with the domain this workspace asked for? Read-only.
 */
async function reconcile(
  context: WorkspaceContext,
  start: LoadedSession,
  workspace: WorkspaceRow,
): Promise<FlowResult> {
  const session = await freshAccess(context, start);
  const owned = await listOwned(context, session);
  const match = owned.find((organization) =>
    sameFqdn(organization.fqdn, workspace.fqdn),
  );
  const now = context.now();

  if (match) {
    return activate(context, session, workspace, match.id);
  }

  if (owned.length > 0) {
    await setWorkspaceStatus(context.database, workspace.id, {
      from: ["dispatched", "intent", "failed"],
      now,
      problem:
        "This Dual account owns an organization that was not created here.",
      to: "conflict",
    });

    return ownedElsewhere(context, session, owned);
  }

  // The account owns nothing: no creation happened (or the organization
  // made elsewhere is gone). Back to the point before creating, with the
  // same domain; the person may ask again.
  const problem =
    workspace.status === "conflict"
      ? null
      : "Dual has no record of the organization, so nothing was created. You can create it now.";

  await setWorkspaceStatus(context.database, workspace.id, {
    from: ["dispatched", "conflict"],
    now,
    problem,
    to: "intent",
  });

  const saved = session.secrets.ownedElsewhere
    ? await saveSession(context, session, { secrets: { ownedElsewhere: null } })
    : session;

  if (!pilotAllowsWorkspace(context.config.bases, null)) {
    return { session: saved, view: { email: saved.secrets.email, organizations: [], step: "connect-organization" } };
  }

  return {
    session: saved,
    view: {
      email: saved.secrets.email,
      organizationName: workspace.organizationName,
      problem,
      step: "create",
    },
  };
}

/** Step one: the Dual account, and Dual's own confirmation email. */
export async function startSignup(
  context: WorkspaceContext,
  token: string | null,
  input: {
    consent: unknown;
    email: unknown;
    organizationName: unknown;
    consolePassword?: unknown;
  },
): Promise<FlowResult> {
  const email = normalizeEmail(input.email);
  const organizationName = normalizeOrganizationName(input.organizationName);
  const consolePassword = input.consolePassword;
  const fieldErrors: Record<string, string> = {};

  if (!organizationName) {
    fieldErrors.organizationName = `Enter a workspace name (${String(NAME_MIN)} to ${String(NAME_MAX)} characters).`;
  }

  if (!email) {
    fieldErrors.email = "Enter a valid email address.";
  }

  if (input.consent !== true) {
    fieldErrors.consent = "Agree to create a Dual account to continue.";
  }

  if (consolePassword !== undefined) {
    const problem = consolePasswordProblem(consolePassword);
    if (problem) fieldErrors.consolePassword = problem;
  }

  if (!email || !organizationName || Object.keys(fieldErrors).length > 0) {
    throw new WorkspaceError(
      "invalid_request",
      "Check the highlighted fields.",
      400,
      { detail: { fieldErrors } },
    );
  }

  await abandonInProgress(context, token);

  const outcome = await callDual(
    "registerAccount",
    // Register once in the network scope. Only send a password the owner
    // chose for Dual Console. It never enters a workspace session or view.
    {
      body:
        typeof consolePassword === "string"
          ? { email, password: consolePassword }
          : { email },
      credential: { kind: "none" },
    },
    context.transport,
  );

  if (outcome.kind === "refused" && outcome.status === 409) {
    throw new WorkspaceError(
      "account_exists",
      "This email already has a Dual account. Sign in with a one-time code instead; nothing new was created.",
      409,
      { detail: { email } },
    );
  }

  if (outcome.kind === "refused" && [400, 422].includes(outcome.status)) {
    if (typeof consolePassword === "string") {
      throw new WorkspaceError(
        "invalid_request",
        "Dual could not register this email and password. Check your details or continue with email codes only.",
        400,
      );
    }
    throw new WorkspaceError(
      "invalid_request",
      "Dual did not accept this email address.",
      400,
      {
        detail: { fieldErrors: { email: "Dual did not accept this address." } },
      },
    );
  }

  if (outcome.kind === "uncertain") {
    throw new WorkspaceError(
      "dual_uncertain",
      "Dual did not confirm the sign-up. If an email from Dual arrives, sign in with a code instead; otherwise try again.",
      502,
    );
  }

  if (outcome.kind !== "ok") {
    throw dualFailure(outcome, "create your account");
  }

  const { account, tokens } = parseLogin(outcome.json);

  if (
    (account.email && !sameMailbox(account.email, email)) ||
    account.disabled
  ) {
    throw new WorkspaceError(
      "readback_mismatch",
      "Dual answered for a different account. Nothing else was done.",
      502,
    );
  }

  const now = context.now();
  const session = await createSession(context, {
    accessExpiresAt: accessTokenExpiry(tokens.accessToken, now, {
      assumedMs: SESSION_LIMITS.assumedAccessMs,
      maxMs: SESSION_LIMITS.maxAccessMs,
    }),
    accessOrgId: null,
    secrets: {
      accessToken: tokens.accessToken,
      // The consent box, ticked with this name: create it once the email
      // is verified, on the "Verify and create workspace" click.
      creationConsentAt: now,
      email,
      organizationName,
      ownedElsewhere: null,
      refreshToken: tokens.refreshToken,
      walletAddress: account.address,
    },
    stage: account.emailVerified ? "create" : "verify",
    walletId: account.id,
    workspaceId: null,
  });

  return { session, view: await viewFor(context, session) };
}

/**
 * Step two: the code from Dual's confirmation email. For a new sign-up that
 * agreed to creation, the same click ("Verify and create workspace", sent
 * with `createWorkspace: true`) goes on to create the organization once,
 * switch into it and read it back. Nothing else creates on its own: not a
 * code request, not a refresh, not a sign-in.
 */
export async function confirmEmail(
  context: WorkspaceContext,
  token: string | null,
  input: { code: unknown; createWorkspace?: unknown },
): Promise<FlowResult> {
  const start = await loadSession(context, token);

  if (!start) {
    throw sessionRequired();
  }

  if (start.row.stage !== "verify") {
    throw wrongStep();
  }

  const code = normalizeCode(input.code);

  if (!code) {
    throw new WorkspaceError(
      "invalid_request",
      "Enter the code from the email Dual sent.",
      400,
      {
        detail: { fieldErrors: { code: "Enter the code from Dual's email." } },
      },
    );
  }

  const outcome = await callDual(
    "verifyEmail",
    {
      body: { code, email: start.secrets.email },
      credential: { kind: "none" },
    },
    context.transport,
  );

  if (outcome.kind === "refused" || outcome.kind === "unauthenticated") {
    throw new WorkspaceError(
      "code_rejected",
      "That code did not work. Check the newest email from Dual, or send a new code.",
      400,
      { detail: { fieldErrors: { code: "That code did not work." } } },
    );
  }

  if (outcome.kind === "rate_limited" || outcome.kind === "unavailable") {
    throw dualFailure(outcome, "check the code");
  }

  // ok, or uncertain: either way the account itself says whether the
  // address is confirmed. A fresh token first, so Dual re-checks it.
  const session = await freshAccess(context, start, { force: true });
  const account = await readAccount(
    context,
    session,
    accountCredential(session),
  );

  if (!account.emailVerified) {
    throw new WorkspaceError(
      "email_not_verified",
      "Dual has not marked your email as confirmed yet. Try the code again or send a new one.",
      409,
    );
  }

  // The stored intent is used once: from here on, creating takes the
  // explicit button.
  const intent =
    input.createWorkspace === true && hasCreationIntent(start)
      ? start.secrets.organizationName
      : null;
  const saved = await saveSession(context, session, {
    secrets: { creationConsentAt: null, walletAddress: account.address },
    stage: "create",
  });

  if (!intent) {
    return { session: saved, view: await viewFor(context, saved) };
  }

  return createOnClick(context, saved, intent);
}

/**
 * The creation a new sign-up agreed to, on its own "Verify and create
 * workspace" click, once the address is verified. The email stays verified
 * whatever happens; anything that stops the creation is said on the Create
 * step, where the person can edit the name and press Create organization.
 */
async function createOnClick(
  context: WorkspaceContext,
  session: LoadedSession,
  organizationName: string,
): Promise<FlowResult> {
  try {
    return await createOrganization(context, session.token, {
      confirm: true,
      organizationName,
    });
  } catch (error) {
    if (!(error instanceof WorkspaceError) || error.code === "session_ended") {
      throw error;
    }

    const current = await loadSession(context, session.token);

    if (!current) {
      throw sessionRequired();
    }

    const view = await viewFor(context, current);

    return {
      session: current,
      view: view.step === "create" ? { ...view, problem: error.message } : view,
    };
  }
}

/** Dual sends another confirmation code to the account's own address. */
export async function resendConfirmation(
  context: WorkspaceContext,
  token: string | null,
): Promise<FlowResult> {
  const start = await loadSession(context, token);

  if (!start) {
    throw sessionRequired();
  }

  if (start.row.stage !== "verify") {
    throw wrongStep();
  }

  const session = await freshAccess(context, start);
  const outcome = await callDual(
    "resendVerification",
    // "The code goes to the address on their account; the request body is
    // not consulted."
    { body: {}, credential: accountCredential(session) },
    context.transport,
  );

  if (outcome.kind === "refused" && outcome.status === 409) {
    // Only for an account that is not confirmed yet: perhaps it already is.
    const account = await readAccount(
      context,
      session,
      accountCredential(session),
    );

    if (account.emailVerified) {
      const saved = await saveSession(context, session, { stage: "create" });

      return { session: saved, view: await viewFor(context, saved) };
    }
  }

  if (outcome.kind !== "ok") {
    throw dualFailure(outcome, "send a new code");
  }

  return { session, view: await viewFor(context, session) };
}

/**
 * Step three, only on the person's say-so: create their organization, or
 * finish one whose creation was already sent.
 */
export async function createOrganization(
  context: WorkspaceContext,
  token: string | null,
  input: { confirm: unknown; organizationName: unknown },
): Promise<FlowResult> {
  const start = await loadSession(context, token);

  if (!start) {
    throw sessionRequired();
  }

  if (start.row.stage === "active") {
    throw new WorkspaceError(
      "already_active",
      "Your workspace is already set up.",
      409,
    );
  }

  if (start.row.stage !== "create" || !start.row.walletId) {
    throw wrongStep();
  }

  if (!pilotAllowsWorkspace(context.config.bases, null)) {
    throw new WorkspaceError("forbidden", "Sign in with an organization invited to the Mainnet pilot.", 403);
  }

  if (input.confirm !== true) {
    throw new WorkspaceError(
      "invalid_request",
      "Confirm that you want to create the organization.",
      400,
    );
  }

  const organizationName = normalizeOrganizationName(input.organizationName);

  if (!organizationName) {
    throw new WorkspaceError(
      "invalid_request",
      "Check the workspace name.",
      400,
      {
        detail: {
          fieldErrors: {
            organizationName: `Enter a workspace name (${String(NAME_MIN)} to ${String(NAME_MAX)} characters).`,
          },
        },
      },
    );
  }

  let session = await freshAccess(context, start);
  const walletId = start.row.walletId;

  // Dual's own word that the email is confirmed, right before creating.
  const account = await readAccount(
    context,
    session,
    accountCredential(session),
  );

  if (!account.emailVerified) {
    session = await saveSession(context, session, { stage: "verify" });

    throw new WorkspaceError(
      "email_not_verified",
      "Dual needs your email confirmed before it creates an organization. Enter the code from Dual's email.",
      409,
    );
  }

  const existing = await readWorkspaceByWallet(context.database, walletId);

  if (existing?.status === "active" && existing.organizationId) {
    return activate(context, session, existing, existing.organizationId);
  }

  if (existing?.status === "dispatched" || existing?.status === "conflict") {
    // Sent before and not settled, or owned elsewhere last time: read,
    // never send again until that is settled.
    return reconcile(context, session, existing);
  }

  // What does this account own already? Only an organization with the
  // domain this workspace asked for may be used; anything else is left
  // alone, and nothing new is created (Dual allows one).
  const owned = await listOwned(context, session);
  const ours = existing
    ? owned.find((organization) => sameFqdn(organization.fqdn, existing.fqdn))
    : undefined;

  if (existing && ours) {
    return activate(context, session, existing, ours.id);
  }

  if (owned.length > 0) {
    if (existing) {
      await setWorkspaceStatus(context.database, existing.id, {
        from: ["intent", "failed"],
        now: context.now(),
        problem:
          "This Dual account owns an organization that was not created here.",
        to: "conflict",
      });
    }

    return ownedElsewhere(context, session, owned);
  }

  if (session.secrets.ownedElsewhere) {
    session = await saveSession(context, session, {
      secrets: { ownedElsewhere: null },
    });
  }

  const workspace = await recordIntent(context.database, {
    fqdn: workspaceFqdn(organizationName, context.config.fqdnSuffix),
    id: randomId("ws"),
    now: context.now(),
    organizationName,
    walletAddress: account.address,
    walletId,
  });

  if (workspace.status !== "intent") {
    return { session, view: await viewFor(context, session) };
  }

  // The point of no return: from here the creation is sent once, and a
  // lost answer is settled by reading.
  if (!(await markDispatched(context.database, workspace.id, context.now()))) {
    return { session, view: await viewFor(context, session) };
  }

  const outcome = await callDual(
    "createOrganization",
    {
      body: { fqdn: workspace.fqdn, name: workspace.organizationName },
      credential: accountCredential(session),
    },
    context.transport,
  );

  if (outcome.kind === "ok") {
    let organizationId: string;

    try {
      organizationId = parseCreated(outcome.json);
    } catch {
      return reconcile(context, session, workspace);
    }

    return activate(context, session, workspace, organizationId);
  }

  if (outcome.kind === "refused" && outcome.status === 409) {
    // Already owns an organization: perhaps this one, from an earlier try.
    return reconcile(context, session, workspace);
  }

  if (outcome.kind === "uncertain") {
    await setWorkspaceStatus(context.database, workspace.id, {
      from: ["dispatched"],
      now: context.now(),
      problem:
        "Dual did not confirm the creation. Nothing will be sent again until Dual has been checked.",
      to: "dispatched",
    });

    try {
      return await reconcile(context, session, workspace);
    } catch {
      return { session, view: await viewFor(context, session) };
    }
  }

  // A definite answer: nothing was created.
  const refused = outcome.kind === "refused";
  const problem =
    refused && outcome.status === 403
      ? "Dual refused: the account's email has to be confirmed first."
      : refused && [400, 422].includes(outcome.status)
        ? "Dual did not accept that organization name. Try a different one."
        : "Dual did not create the organization. You can try again.";

  await setWorkspaceStatus(context.database, workspace.id, {
    from: ["dispatched"],
    now: context.now(),
    problem,
    // Not processed (busy, unavailable, session) may simply be tried again;
    // a refusal stays a refusal until the name changes.
    to: refused ? "failed" : "intent",
  });

  if (refused) {
    throw new WorkspaceError(
      outcome.status === 403 ? "email_not_verified" : "dual_refused",
      problem,
      outcome.status === 403 ? 409 : 400,
    );
  }

  throw dualFailure(outcome, "create the organization");
}

/**
 * "Check again": after an uncertain creation, or after the person removed
 * an organization made elsewhere. Reads only; never creates.
 */
export async function checkOrganization(
  context: WorkspaceContext,
  token: string | null,
): Promise<FlowResult> {
  const start = await loadSession(context, token);

  if (!start) {
    throw sessionRequired();
  }

  if (start.row.stage !== "create" || !start.row.walletId) {
    return { session: start, view: await viewFor(context, start) };
  }

  const workspace = await readWorkspaceByWallet(
    context.database,
    start.row.walletId,
  );

  if (workspace && ["dispatched", "conflict"].includes(workspace.status)) {
    return reconcile(context, start, workspace);
  }

  const session = await freshAccess(context, start);
  const owned = await listOwned(context, session);
  const ours = workspace
    ? owned.find((organization) => sameFqdn(organization.fqdn, workspace.fqdn))
    : undefined;

  if (workspace && ours) {
    return activate(context, session, workspace, ours.id);
  }

  if (owned.length > 0) {
    return ownedElsewhere(context, session, owned);
  }

  const saved = session.secrets.ownedElsewhere
    ? await saveSession(context, session, { secrets: { ownedElsewhere: null } })
    : session;

  return { session: saved, view: await viewFor(context, saved) };
}

/** Returning senders: Dual emails a one-time code. */
export async function requestSignInCode(
  context: WorkspaceContext,
  token: string | null,
  input: { email: unknown },
): Promise<FlowResult> {
  const email = normalizeEmail(input.email);

  if (!email) {
    throw new WorkspaceError(
      "invalid_request",
      "Enter a valid email address.",
      400,
      { detail: { fieldErrors: { email: "Enter a valid email address." } } },
    );
  }

  const carried = await abandonInProgress(context, token);

  const outcome = await callDual(
    "requestSignInCode",
    // No organization_id: workspace accounts live in the network scope.
    { body: { email }, credential: { kind: "none" } },
    context.transport,
  );

  // Dual answers the same whether or not the address has an account, and
  // so does this app.
  if (outcome.kind === "refused" && [400, 422].includes(outcome.status)) {
    throw new WorkspaceError(
      "invalid_request",
      "Dual did not accept this email address.",
      400,
      {
        detail: { fieldErrors: { email: "Dual did not accept this address." } },
      },
    );
  }

  if (outcome.kind !== "ok" && outcome.kind !== "refused") {
    throw dualFailure(outcome, "send a sign-in code");
  }

  // A code request never creates anything. A new sign-up that confirms its
  // address with a sign-in code instead keeps its consent for its own
  // "Verify and create workspace" click: same address, and bound to the
  // account that sign-up registered (checked again when the code is used).
  const consent =
    carried !== null && sameAddress(carried.email, email)
      ? carried.consent
      : null;

  const session = await createSession(context, {
    accessExpiresAt: null,
    accessOrgId: null,
    secrets: {
      accessToken: null,
      creationConsentAt: consent?.at ?? null,
      email,
      // A sign-up that switched to a sign-in code keeps the name it typed,
      // to offer it on the Create step.
      organizationName:
        carried && sameMailbox(carried.email, email)
          ? carried.organizationName
          : null,
      ownedElsewhere: null,
      refreshToken: null,
      walletAddress: null,
    },
    stage: "sign_in",
    walletId: consent?.walletId ?? null,
    workspaceId: null,
  });

  return { session, view: await viewFor(context, session) };
}

/**
 * Returning senders: the code, then their workspace or an explicit choice
 * between their own workspace and those they joined.
 * A new sign-up confirming its address this way may also create, on its
 * own click (`createWorkspace: true`), and only for the account it
 * registered; nobody else's sign-in ever creates.
 */
export async function signIn(
  context: WorkspaceContext,
  token: string | null,
  input: { code: unknown; createWorkspace?: unknown },
): Promise<FlowResult> {
  const pending = await loadSession(context, token);

  if (!pending) {
    throw sessionRequired();
  }

  if (pending.row.stage !== "sign_in") {
    throw wrongStep();
  }

  const code = normalizeCode(input.code);

  if (!code) {
    throw new WorkspaceError(
      "invalid_request",
      "Enter the code from the email Dual sent.",
      400,
      {
        detail: { fieldErrors: { code: "Enter the code from Dual's email." } },
      },
    );
  }

  const outcome = await callDual(
    "signIn",
    {
      body: { email: pending.secrets.email, otp: code },
      credential: { kind: "none" },
    },
    context.transport,
  );

  if (outcome.kind !== "ok") {
    logSignInFailure(outcome);
  }

  if (outcome.kind === "refused" || outcome.kind === "unauthenticated") {
    throw new WorkspaceError(
      "code_rejected",
      "That code did not work. Enter the case-sensitive password from the body of the latest email from Dual, or request a new code.",
      400,
      { detail: { fieldErrors: { code: "That code did not work." } } },
    );
  }

  if (outcome.kind !== "ok") {
    throw dualFailure(outcome, "sign you in");
  }

  const { account, tokens } = parseLogin(outcome.json);

  if (
    (account.email && !sameMailbox(account.email, pending.secrets.email)) ||
    account.disabled
  ) {
    throw new WorkspaceError(
      "readback_mismatch",
      "Dual answered for a different account. You were not signed in.",
      502,
    );
  }

  const consentApplies =
    hasCreationIntent(pending) && pending.row.walletId === account.id;

  // A new session (and cookie) for the signed-in person; the pending one
  // goes. Signing in never reuses a session id.
  const now = context.now();
  let session = await createSession(context, {
    accessExpiresAt: accessTokenExpiry(tokens.accessToken, now, {
      assumedMs: SESSION_LIMITS.assumedAccessMs,
      maxMs: SESSION_LIMITS.maxAccessMs,
    }),
    accessOrgId: null,
    secrets: {
      accessToken: tokens.accessToken,
      // Kept only while Dual's confirmation code is still needed; otherwise
      // it is used on this click or dropped.
      creationConsentAt:
        consentApplies && !account.emailVerified
          ? pending.secrets.creationConsentAt
          : null,
      email: pending.secrets.email,
      organizationName: pending.secrets.organizationName,
      ownedElsewhere: null,
      refreshToken: tokens.refreshToken,
      walletAddress: account.address,
    },
    // Signing in with a code confirms the address. Should Dual still say
    // otherwise, its confirmation code comes first.
    stage: account.emailVerified ? "create" : "verify",
    walletId: account.id,
    workspaceId: null,
  });

  await endSession(context, pending, { signOutAtDual: false });

  if (session.row.stage === "verify") {
    return { session, view: await viewFor(context, session) };
  }

  // The workspace is found by the Dual account's id, never by email.
  const workspace = await readWorkspaceByWallet(context.database, account.id);

  if (workspace?.status === "active" && workspace.organizationId && pilotAllowsWorkspace(context.config.bases, workspace.organizationId)) {
    // An owner can also have accepted an invitation elsewhere. Offer both
    // before switching; the server seals the exact choices for this session.
    const workspaces = await listSignInWorkspaces(context, session);

    if (workspaces.length > 1) {
      const saved = await saveSession(context, session, {
        secrets: { memberChoices: memberChoicesOf(workspaces) },
      });

      return { session: saved, view: await viewFor(context, saved) };
    }

    return activate(context, session, workspace, workspace.organizationId);
  }

  if (workspace?.status === "dispatched" || workspace?.status === "conflict") {
    return reconcile(context, session, workspace);
  }

  // Not the owner of a workspace here: a teammate in one? Creating stays a
  // click of its own, so a sign-up's own creation never joins instead.
  if (!(consentApplies && input.createWorkspace === true)) {
    const joined = await signInAsMember(context, session);

    if (joined) {
      return joined;
    }
  }

  const owned = await listOwned(context, session);
  const ours = workspace
    ? owned.find((organization) => sameFqdn(organization.fqdn, workspace.fqdn))
    : undefined;

  if (workspace && ours) {
    return activate(context, session, workspace, ours.id);
  }

  if (owned.length > 0) {
    // Show the existing organisation using this installation's connection
    // policy. Sign-in itself does not bind it.
    return ownedElsewhere(context, session, owned);
  }

  session = await saveSession(context, session, {
    secrets: {
      organizationName:
        workspace?.organizationName ?? session.secrets.organizationName,
    },
  });

  const intent =
    consentApplies && input.createWorkspace === true
      ? session.secrets.organizationName
      : null;

  if (intent) {
    return createOnClick(context, session, intent);
  }

  return { session, view: await viewFor(context, session) };
}

// ------------------------------------------------------------- teammates
//
// A teammate is a Dual account that accepted an invitation to the
// organization of a workspace made here. It signs in to that same workspace
// as a member: never as its owner, and never with the owner's token. Being
// a member is Dual's to say, each time: listed with the role "member" and
// accepted (when Dual lists members at all), and GET /myrole, made with a
// token scoped to exactly that organization, answering "member". Only
// workspaces already active here count; none is ever made or matched by
// name or domain, and an id from the browser is never enough.

export const MEMBER_ROLE = "member";

export type MembershipProof =
  | { account: DualAccount; kind: "ok"; organization: DualOrganization }
  | { kind: "denied"; reason: string; unauthenticated: boolean }
  | { kind: "unavailable" };

/**
 * Asks Dual, with the member's own token scoped to the workspace's
 * organization, whether this account is an accepted member of exactly that
 * organization, with the role "member". Reads only.
 */
export async function proveMembership(
  context: WorkspaceContext,
  credential: { kind: "access"; organizationId: string; token: string },
  workspace: WorkspaceRow,
  expectedWalletId: string | null,
): Promise<MembershipProof> {
  const scopedOrganization = accessTokenOrganization(credential.token);

  if (scopedOrganization && scopedOrganization !== credential.organizationId) {
    return {
      kind: "denied",
      reason: "The session belongs to a different workspace.",
      unauthenticated: false,
    };
  }

  const params = { organizationId: credential.organizationId };
  const [read, role, accountRead] = await Promise.all([
    callDual("readOrganization", { credential, params }, context.transport),
    callDual("readMyRole", { credential, params }, context.transport),
    callDual("readAccount", { credential }, context.transport),
  ]);

  for (const outcome of [read, role, accountRead]) {
    if (
      outcome.kind === "unauthenticated" ||
      (outcome.kind === "refused" && [403, 404].includes(outcome.status))
    ) {
      return {
        kind: "denied",
        reason: "Dual does not let this account into the organization.",
        unauthenticated: outcome.kind === "unauthenticated",
      };
    }
  }

  if (read.kind !== "ok" || role.kind !== "ok" || accountRead.kind !== "ok") {
    return { kind: "unavailable" };
  }

  let organization: DualOrganization;
  let roleName: string;
  let account: DualAccount;

  try {
    organization = parseOrganization(read.json);
    roleName = parseRole(role.json).name;
    account = parseAccount(accountRead.json);
  } catch {
    return { kind: "unavailable" };
  }

  if (
    !account.activated ||
    !account.emailVerified ||
    account.disabled ||
    (expectedWalletId !== null && account.id !== expectedWalletId)
  ) {
    return {
      kind: "denied",
      reason: "The session account could not be verified.",
      unauthenticated: false,
    };
  }

  const walletId = account.id;
  const entry = organization.members?.find(
    (member) => member.walletId === walletId,
  );
  const listedAsMember =
    entry?.roleName === MEMBER_ROLE && entry.inviteStatus === "accepted";
  const problem =
    organization.id !== credential.organizationId ||
    organization.id !== workspace.organizationId
      ? "Dual answered for a different organization."
      : walletId === workspace.walletId
        ? "This account owns the workspace."
        : organization.ownerId !== null &&
            organization.ownerId !== workspace.walletId
          ? "The organization's owner is not this workspace's."
          : organization.members !== null && !listedAsMember
            ? "Dual does not list this account as an accepted member."
            : roleName !== MEMBER_ROLE
              ? "Dual does not give this account the member role."
              : null;

  return problem
    ? { kind: "denied", reason: problem, unauthenticated: false }
    : { account, kind: "ok", organization };
}

/**
 * The active workspaces here whose organizations this account is an
 * accepted member of (not their owner), by exact organization id.
 */
async function listMemberWorkspaces(
  context: WorkspaceContext,
  session: LoadedSession,
): Promise<WorkspaceRow[]> {
  const walletId = session.row.walletId;
  const listed: DualOrganization[] = [];
  let next: string | null = null;

  for (let page = 0; page < 4; page += 1) {
    const outcome = await callDual(
      "listMemberships",
      {
        credential: accountCredential(session),
        query: {
          limit: "25",
          role_name: MEMBER_ROLE,
          ...(next ? { next } : {}),
        },
      },
      context.transport,
    );

    if (outcome.kind !== "ok") {
      throw dualFailure(outcome, "list the workspaces you joined");
    }

    const list = parseOrganizationList(outcome.json);

    listed.push(...list.organizations);
    next = list.next;

    if (!next) {
      break;
    }
  }

  // Some answers leave the members out; then GET /myrole decides, later.
  const eligible = listed.filter(
    (organization) =>
      pilotAllowsWorkspace(context.config.bases, organization.id) &&
      (!organization.members || organization.members.some(
        (member) =>
          member.walletId === walletId &&
          member.roleName === MEMBER_ROLE &&
          member.inviteStatus === "accepted",
      )),
  );
  const workspaces = await readActiveWorkspacesByOrganization(
    context.database,
    eligible.map((organization) => organization.id),
  );

  return workspaces
    .filter(
      (workspace) =>
        workspace.walletId !== walletId &&
        eligible.some(
          (organization) =>
            organization.id === workspace.organizationId &&
            (organization.ownerId === null ||
              organization.ownerId === workspace.walletId),
        ),
    )
    .sort(
      (a, b) =>
        a.organizationName.localeCompare(b.organizationName) ||
        a.id.localeCompare(b.id),
    );
}

/** Owned and joined active workspaces, matched to Dual by exact identity. */
async function listSignInWorkspaces(
  context: WorkspaceContext,
  session: LoadedSession,
): Promise<WorkspaceRow[]> {
  const joined = await listMemberWorkspaces(context, session);
  const owned = session.row.walletId
    ? await readWorkspaceByWallet(context.database, session.row.walletId)
    : null;

  if (owned?.status === "active" && owned.organizationId && pilotAllowsWorkspace(context.config.bases, owned.organizationId)) {
    const listed = (await listOwned(context, session)).find(
      (organization) => organization.id === owned.organizationId,
    );

    if (listed && !proveListedOwnership(context, listed, owned.walletId, owned.fqdn)) {
      joined.push(owned);
    }
  }

  return joined.sort(
    (a, b) =>
      a.organizationName.localeCompare(b.organizationName) ||
      a.id.localeCompare(b.id),
  );
}

function notLetIn(workspace: WorkspaceRow, reason: string): WorkspaceError {
  return new WorkspaceError(
    "forbidden",
    `You were not signed in to ${workspace.organizationName}: ${reason}`,
    403,
  );
}

/**
 * Switches a signed-in teammate into the workspace's organization and
 * proves the membership as the switched session: the account, the
 * organization and the role. Only then is the session a member's.
 */
async function activateMember(
  context: WorkspaceContext,
  start: LoadedSession,
  workspace: WorkspaceRow,
): Promise<FlowResult> {
  const session = await freshAccess(context, start);
  const walletId = session.row.walletId;
  const organizationId = workspace.organizationId;

  if (
    !walletId ||
    !organizationId ||
    workspace.status !== "active" ||
    walletId === workspace.walletId
  ) {
    throw sessionRequired();
  }

  const switched = await callDual(
    "switchOrganization",
    { body: { id: organizationId }, credential: accountCredential(session) },
    context.transport,
  );

  if (switched.kind === "refused" || switched.kind === "unauthenticated") {
    throw notLetIn(workspace, "Dual did not let this account switch into it.");
  }

  if (switched.kind !== "ok") {
    throw dualFailure(switched, "switch into the workspace you joined");
  }

  const { accessToken, organization: switchedTo } = parseSwitch(switched.json);

  if (switchedTo.id !== organizationId) {
    throw new WorkspaceError(
      "readback_mismatch",
      "Dual switched to a different organization than the one asked for. Nothing was used.",
      502,
    );
  }

  const scoped = {
    kind: "access" as const,
    organizationId,
    token: accessToken,
  };
  const proof = await proveMembership(context, scoped, workspace, walletId);

  if (proof.kind === "unavailable") {
    throw new WorkspaceError(
      "dual_unavailable",
      "Dual could not confirm your membership just now. Try again in a moment.",
      503,
    );
  }

  if (proof.kind === "denied") {
    throw notLetIn(workspace, proof.reason);
  }

  const now = context.now();
  const saved = await saveSession(context, session, {
    accessExpiresAt: accessTokenExpiry(accessToken, now, {
      assumedMs: SESSION_LIMITS.assumedAccessMs,
      maxMs: SESSION_LIMITS.maxAccessMs,
    }),
    accessOrgId: organizationId,
    role: "member",
    secrets: {
      accessToken,
      memberChoices: null,
      organizationName: null,
      walletAddress: proof.account.address,
    },
    stage: "active",
    workspaceId: workspace.id,
  });

  return {
    session: saved,
    view: workspace.enterprisePolicy != null ? { step: "enterprise" } : {
      organization: { id: organizationId, name: workspace.organizationName },
      step: "active",
    },
  };
}

/**
 * After a sign-in that found no workspace this account owns: the one it
 * joined, or the names of those it joined to pick from. Null when none.
 */
async function signInAsMember(
  context: WorkspaceContext,
  session: LoadedSession,
): Promise<FlowResult | null> {
  const workspaces = await listMemberWorkspaces(context, session);
  const [only] = workspaces;

  if (!only) {
    return null;
  }

  if (workspaces.length === 1) {
    try {
      return await activateMember(context, session, only);
    } catch (error) {
      // Listed without its members, but Dual did not let this account in
      // (an invitation not accepted yet): no workspace to open after all.
      if (error instanceof WorkspaceError && error.code === "forbidden") {
        return null;
      }

      throw error;
    }
  }

  const saved = await saveSession(context, session, {
    secrets: { memberChoices: memberChoicesOf(workspaces) },
  });

  return { session: saved, view: await viewFor(context, saved) };
}

/** What a picker offers, sealed in the session: names, by place. */
function memberChoicesOf(workspaces: WorkspaceRow[]): MemberChoice[] | null {
  return workspaces.length > 0
    ? workspaces.slice(0, MEMBER_CHOICES_MAX).map((workspace) => ({
        name: workspace.organizationName,
        organizationId: workspace.organizationId ?? "",
        workspaceId: workspace.id,
      }))
    : null;
}

/**
 * The workspace a signed-in person picked, by its place in the list this
 * session was offered. Dual is asked again before it is used.
 */
export async function chooseWorkspace(
  context: WorkspaceContext,
  token: string | null,
  input: { choice: unknown },
): Promise<FlowResult> {
  const start = await loadSession(context, token);

  if (!start) {
    throw sessionRequired();
  }

  const choices = start.secrets.memberChoices;

  if (start.row.stage !== "create" || !start.row.walletId || !choices) {
    throw wrongStep();
  }

  const chosen =
    typeof input.choice === "number" && Number.isInteger(input.choice)
      ? choices[input.choice]
      : undefined;

  if (!chosen) {
    throw new WorkspaceError(
      "invalid_request",
      "Choose one of the workspaces listed.",
      400,
    );
  }

  const session = await freshAccess(context, start);
  const workspaces = await listSignInWorkspaces(context, session);
  const current = workspaces.find(
    (workspace) =>
      workspace.id === chosen.workspaceId &&
      workspace.organizationId === chosen.organizationId,
  );

  if (!current) {
    await saveSession(context, session, {
      secrets: { memberChoices: memberChoicesOf(workspaces) },
    });

    throw new WorkspaceError(
      "wrong_step",
      "That workspace is no longer available to this account. Reload the page to see your workspaces.",
      409,
    );
  }

  return current.walletId === session.row.walletId
    ? activate(context, session, current, chosen.organizationId, {
        verifyOwnerRole: true,
      })
    : activateMember(context, session, current);
}

/** Gives up an in-progress sign-in or sign-up in this browser. */
export async function restartFlow(
  context: WorkspaceContext,
  token: string | null,
): Promise<FlowResult> {
  const session = await loadSession(context, token);

  if (session) {
    if (session.row.stage === "active") {
      throw new WorkspaceError(
        "already_active",
        "You are signed in to your workspace. Use Sign out instead.",
        409,
      );
    }

    await endSession(context, session, { signOutAtDual: true });
  }

  return { session: null, view: { step: "start" } };
}

export async function signOut(
  context: WorkspaceContext,
  token: string | null,
): Promise<FlowResult> {
  const session = await loadSession(context, token);

  if (session) {
    await endSession(context, session, { signOutAtDual: true });
  }

  return { session: null, view: { step: "start" } };
}

/** For log lines: which session, without saying anything about it. */
export function sessionLogRef(session: LoadedSession | null): string | null {
  return session ? logRef(session.row.id) : null;
}
