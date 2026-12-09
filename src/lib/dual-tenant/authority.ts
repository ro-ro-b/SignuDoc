import { withTransaction } from "../db/connection.ts";
import { callDual, type DualOutcome } from "../dual-workspace/client.ts";
import {
  accessTokenOrganization,
  hasAcceptedOwnerMembership,
  parseAccount,
  parseOrganization,
} from "../dual-workspace/contract.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import {
  requireActiveWorkspace,
  requireActiveOwnerSession,
  requireWorkspaceViewer,
  WorkspaceAccess,
  type BoundWorkspace,
} from "../dual-workspace/console.ts";
import type { LoadedSession, WorkspaceSession } from "../dual-workspace/session.ts";
import type { WorkspaceRole } from "../dual-workspace/store.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  callTenantDual,
  type TenantCallInput,
  type TenantCredential,
  type TenantOperationName,
} from "./client.ts";
import type { TenantContext } from "./context.ts";
import {
  parseApiKeyList,
  parseCreatedApiKey,
  parseOwnedOrganization,
  parseProvedAccount,
  parseTenantRole,
  type ApiKeyRead,
} from "./contract.ts";
import { openAuthority, sealAuthority } from "./crypto.ts";
import {
  AUTHORITY_MARGIN_HOURS,
  AUTHORITY_MAX_HOURS,
  AUTHORITY_PERMISSIONS,
  REQUIRED_SENDER_PERMISSIONS,
  TenantError,
  authorityNameFor,
  tenantRecordOf,
} from "./protocol.ts";
import { sameAddress, sha256Hex } from "./snapshot.ts";
import {
  abandonTenantWrite,
  claimTenantWrite,
  closeRevokedAuthorityWrite,
  confirmTenantWrite,
  destroyAuthority,
  latestWrite,
  listUnrevokedAuthorities,
  markAuthorityRevoked,
  openTenantWrite,
  readTenantAgreement,
  readTenantWrites,
  recordTenantDispatch,
  setAuthority,
  settleTenantWriteNotApplied,
  type TenantAgreement,
  type TenantWrite,
} from "./store.ts";

// Who may write, and with what.
//
// While the sender is signed in, the app acts with the sender's own access
// token, scoped to their organization, and only after proving from Dual, at
// that moment, that the session is the workspace's own custodial account,
// that it owns the organization, and that its role allows each step.
//
// For the writes that come after the sender has left (each guest's
// signature, the completion), the app holds one API key per agreement,
// created by the sender's session with ONE permission (ebus.actions create),
// living until a little after the envelope's deadline, sealed the moment
// Dual returns it, read back before it is relied on, and cleared when the
// agreement ends. It is never the sender's session.
//
// Dual scopes that permission by class of action, not by agreement: it lets
// the key run actions as the sender's account, and Dual does not tie it to
// this agreement's template or object. The template's own actions (mint and
// update only) limit what can be done to this agreement's object, not
// where else the key can act. Confining the key to this one agreement is
// this app's doing: it is sealed bound to the agreement, the key and the
// organization, and the app uses it only for that agreement's own updates,
// to its object, each sent once Dual shows the stage before, at an action
// number Dual prepared for exactly that action. Until it expires or is
// revoked, Dual itself would accept from it any action that ebus.actions
// create allows.

export type SenderPresence<T extends WorkspaceSession = WorkspaceSession> = {
  access: WorkspaceAccess;
  session: T;
  workspace: BoundWorkspace;
};

export type ProvedSender = {
  /** The custodial account's address, lower case. */
  address: string;
  email: string;
  organizationId: string;
  roleName: string;
  walletId: string;
};

/**
 * Someone who may read the workspace's agreements: its owner, or a
 * teammate Dual vouches for on this request. Carries no token to act with.
 */
export type ViewerPresence<T extends WorkspaceSession = WorkspaceSession> = {
  role: WorkspaceRole;
  session: T;
  workspace: BoundWorkspace;
};

export async function viewerPresence(
  context: TenantContext,
  token: string | null,
): Promise<ViewerPresence<LoadedSession>> {
  const viewer = await requireWorkspaceViewer(context.workspace, token);

  if (viewer.role === "owner") {
    // As before for the owner: a fresh token for their organization.
    await ownerPresence(context, viewer.session, viewer.workspace);
  }

  return viewer;
}

/**
 * The signed-in sender, who must be the workspace's owner, and a fresh
 * access token for their organization.
 */
export async function senderPresence(
  context: TenantContext,
  token: string | null,
): Promise<SenderPresence<LoadedSession>> {
  const { session, workspace } = await requireActiveWorkspace(
    context.workspace,
    token,
  );

  return ownerPresence(context, session, workspace);
}

/** A validated connector grant refers to the server-side session, never its cookie. */
export async function senderPresenceForGrant(
  context: TenantContext,
  session: WorkspaceSession | null,
): Promise<SenderPresence> {
  const bound = await requireActiveOwnerSession(context.workspace, session);
  return ownerPresence(context, bound.session, bound.workspace);
}

async function ownerPresence<T extends WorkspaceSession>(
  context: TenantContext,
  session: T,
  workspace: BoundWorkspace,
): Promise<SenderPresence<T>> {
  if (!workspace.walletAddress) {
    throw new TenantError(
      "identity_unproved",
      "This workspace has no account address on record. Sign out and in again.",
      409,
    );
  }

  return {
    access: await WorkspaceAccess.open(context.workspace, session, workspace),
    session,
    workspace,
  };
}

export function sessionCredential(presence: SenderPresence): TenantCredential {
  const credential = presence.access.credential();

  return {
    kind: "session",
    organizationId: presence.workspace.organizationId,
    token: credential.token,
  };
}

/** A refusal for an answer that was not a plain yes. */
export function outcomeError(outcome: DualOutcome, what: string): TenantError {
  switch (outcome.kind) {
    case "unauthenticated":
      return new TenantError(
        "identity_unproved",
        `Dual did not accept this session for ${what}. Sign in again; nothing was changed.`,
        403,
      );
    case "rate_limited":
      return new TenantError(
        "dual_unavailable",
        `Dual is busy, so ${what} could not be done. Try again in a moment; nothing was sent twice.`,
        429,
      );
    case "refused":
      return outcome.status === 403
        ? new TenantError(
            "forbidden",
            `Your role in this organization does not allow ${what}.`,
            403,
          )
        : new TenantError(
            "dual_refused",
            `Dual refused ${what} (HTTP ${String(outcome.status)}). Nothing was changed.`,
            409,
          );
    case "uncertain":
      return new TenantError(
        "dual_uncertain",
        `Dual's answer for ${what} was lost. It is never sent again; it is settled by reading.`,
        503,
      );
    default:
      return new TenantError(
        "dual_unavailable",
        `Dual could not be reached for ${what}. Try again in a moment.`,
        503,
      );
  }
}

/**
 * One request with the sender's session. A read refused as unauthenticated
 * is tried once more after one refresh of the access token; a write never
 * is.
 */
export async function withSession(
  context: TenantContext,
  presence: SenderPresence,
  name: TenantOperationName,
  input: Omit<TenantCallInput, "credential">,
  { read }: { read: boolean },
): Promise<DualOutcome> {
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await callTenantDual(
      name,
      { ...input, credential: sessionCredential(presence) },
      context.transport,
    );

    if (
      read &&
      attempt === 0 &&
      outcome.kind === "unauthenticated" &&
      (await presence.access.refreshOnce())
    ) {
      continue;
    }

    return outcome;
  }
}

/**
 * One identity read with the presence's own token, scoped to the
 * workspace's organization: the owner's, or (approvers.ts) the named
 * approver's. Refreshed once on a 401; anything else but a yes refuses.
 */
export async function identityRead(
  context: TenantContext,
  presence: SenderPresence,
  name: "readAccount" | "readMyRole" | "readOrganization",
  what: string,
  checkTokenScope = false,
): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    const credential = presence.access.credential();
    if (checkTokenScope) {
      const tokenOrg = accessTokenOrganization(credential.token);
      if (tokenOrg !== null && tokenOrg !== presence.workspace.organizationId) {
        throw new TenantError(
          "identity_unproved",
          "This session is signed in to a different organization. Nothing was written.",
          403,
        );
      }
    }
    const outcome = await callDual(
      name,
      {
        credential,
        ...(name === "readAccount"
          ? {}
          : { params: { organizationId: presence.workspace.organizationId } }),
      },
      context.workspace.transport,
    );

    if (outcome.kind === "ok") {
      return outcome.json;
    }

    if (
      attempt === 0 &&
      outcome.kind === "unauthenticated" &&
      (await presence.access.refreshOnce())
    ) {
      continue;
    }

    throw outcomeError(outcome, what);
  }
}

function legacyOwnerRosterAgrees(organizationJson: unknown, walletId: string) {
  const organization = parseOrganization(organizationJson);
  return organization.members === null || (
    hasAcceptedOwnerMembership(organization, walletId) &&
    organization.members.filter(
      (member) => member.walletId === walletId ||
        (member.roleName === "owner" && member.inviteStatus === "accepted"),
    ).length === 1
  );
}

/**
 * Proves, from Dual and at this moment, who is about to write: the
 * workspace's own account (same id and address), custodial (Dual signs for
 * it), confirmed and not disabled, owner of the workspace's organization,
 * with a role that allows every step. Throws with the reason otherwise;
 * nothing is written for a sender who cannot be proved.
 */
export async function proveSender(
  context: TenantContext,
  presence: SenderPresence,
  { allowLegacyMainnetOwner = false }: { allowLegacyMainnetOwner?: boolean } = {},
): Promise<ProvedSender> {
  const { workspace } = presence;
  const checkLegacyOwner = allowLegacyMainnetOwner &&
    workspaceNetwork(context.transport.bases) === "mainnet";
  const [accountJson, organizationJson, roleJson] = await Promise.all([
    identityRead(context, presence, "readAccount", "your account", checkLegacyOwner),
    identityRead(context, presence, "readOrganization", "your organization", checkLegacyOwner),
    identityRead(context, presence, "readMyRole", "your role", checkLegacyOwner),
  ]);
  const account = parseProvedAccount(accountJson);
  const organization = parseOwnedOrganization(organizationJson);
  const role = parseTenantRole(roleJson);
  const problems: string[] = [];

  if (account.id !== workspace.walletId) {
    problems.push("the session is not the workspace's own account");
  }

  if (!sameAddress(account.address, workspace.walletAddress)) {
    problems.push("the account's address is not the one this workspace has");
  }

  if (account.custody !== "custodial") {
    problems.push(
      "the account is not custodial: Dual does not sign for it, so this app cannot record on its behalf",
    );
  }

  if (!account.emailVerified || account.disabled) {
    problems.push("the account is not confirmed, or is disabled");
  }

  if (organization.id !== workspace.organizationId) {
    problems.push("Dual answered for a different organization");
  }

  // Legacy Mainnet organizations may omit owner_id. Use the live role from
  // the exact organization, with the active account and any roster agreeing.
  const legacyOwner = checkLegacyOwner &&
    organization.ownerId === null &&
    organization.id === workspace.organizationId &&
    role.name === "owner" &&
    parseAccount(accountJson).activated &&
    legacyOwnerRosterAgrees(organizationJson, workspace.walletId);
  if (organization.ownerId !== workspace.walletId && !legacyOwner) {
    problems.push("the account does not own this organization");
  }

  for (const [resource, action] of REQUIRED_SENDER_PERMISSIONS) {
    if (!role.can(resource, action)) {
      problems.push(`the role does not allow ${resource}.${action}`);
    }
  }

  if (problems.length > 0) {
    throw new TenantError(
      "identity_unproved",
      `Dual does not show this session as the sender this app records for: ${problems.join("; ")}. Nothing was written.`,
      403,
    );
  }

  return {
    address: account.address.toLowerCase(),
    email: account.email ?? presence.session.secrets.email,
    organizationId: organization.id,
    roleName: role.name,
    walletId: account.id,
  };
}

// ---------------------------------------------------------------- the key

const HOUR_MS = 60 * 60 * 1000;
/** The key must outlive whatever it is about to be used for by this much. */
const AUTHORITY_SPARE_MS = 2 * 60 * 1000;
/** Leeway between Dual's clock and this server's when reading an expiry back. */
const EXPIRY_LEEWAY_MS = 10 * 60 * 1000;

function authorityBinding(agreement: TenantAgreement, keyId: string) {
  return {
    authorityKeyId: keyId,
    envelopeId: agreement.envelopeId,
    organizationId: agreement.organizationId,
  };
}

/** Hours the key lives: to the deadline and a margin, within Dual's limit. */
export function authorityLifetimeHours(deadlineMs: number, now: number): number {
  const hours =
    Math.ceil(Math.max(0, deadlineMs - now) / HOUR_MS) + AUTHORITY_MARGIN_HOURS;

  return Math.min(AUTHORITY_MAX_HOURS, Math.max(1, hours));
}

function exactlyTheAuthorityPermissions(
  permissions: ApiKeyRead["permissions"],
): boolean {
  return (
    canonicalJson(
      permissions.map((permission) => ({
        crud: permission.crud,
        resource: permission.resource,
      })),
    ) === canonicalJson(AUTHORITY_PERMISSIONS)
  );
}

/**
 * The agreement's live key, opened, or a refusal saying why there is none.
 * Nothing is sent with a key that is gone, sealed for another row, key or
 * organization, or about to expire.
 */
export function openLiveAuthority(
  context: TenantContext,
  agreement: TenantAgreement,
): { keyId: string; secret: string } {
  const keyId = agreement.authorityKeyId;
  const secret =
    keyId && agreement.authoritySealed
      ? openAuthority(
          context.key,
          agreement.authoritySealed,
          authorityBinding(agreement, keyId),
        )
      : null;

  if (!keyId || !secret) {
    throw new TenantError(
      "authority_unavailable",
      agreement.authorityDestroyedAt
        ? "This agreement's Dual key was cleared when the agreement ended."
        : "This agreement's Dual key cannot be opened here (it is missing, or the workspace secret changed). The sender renews it from the agreement's page.",
      409,
    );
  }

  if (
    agreement.authorityExpiresAt === null ||
    agreement.authorityExpiresAt <= context.now() + AUTHORITY_SPARE_MS
  ) {
    throw new TenantError(
      "authority_unavailable",
      "This agreement's Dual key has expired. The sender renews it from the agreement's page.",
      409,
    );
  }

  return { keyId, secret };
}

/** Revokes one key at Dual. True once Dual has no such key. */
async function revokeAtDual(
  context: TenantContext,
  presence: SenderPresence,
  keyId: string,
): Promise<boolean> {
  const outcome = await withSession(
    context,
    presence,
    "deleteApiKey",
    { params: { keyId } },
    { read: false },
  );

  // 404: Dual has no such key for this wallet (already deleted or expired).
  return (
    outcome.kind === "ok" ||
    (outcome.kind === "refused" && outcome.status === 404)
  );
}

/**
 * Ends an agreement's key: the sealed secret is cleared here first, then
 * the key is revoked at Dual with the sender's session. A key that cannot
 * be revoked now stays listed until it is, and expires on its own anyway.
 */
export async function retireAuthority(
  context: TenantContext,
  presence: SenderPresence,
  agreement: TenantAgreement,
): Promise<void> {
  // Never for an agreement this version cannot account for: its key is not
  // this version's to clear or revoke.
  tenantRecordOf(agreement);

  await destroyAuthority(context.database, agreement.envelopeId, context.now());

  if (
    agreement.authorityKeyId &&
    !agreement.authorityRevokedAt &&
    (await revokeAtDual(context, presence, agreement.authorityKeyId))
  ) {
    await markAuthorityRevoked(
      context.database,
      agreement.envelopeId,
      agreement.authorityKeyId,
      context.now(),
    );
  }
}

/** Revokes cleared keys in the workspace, optionally limited to one agreement. */
export async function revokeClearedAuthorities(
  context: TenantContext,
  presence: SenderPresence,
  onlyEnvelopeId?: string,
): Promise<number> {
  let revoked = 0;

  for (const { envelopeId, keyId } of await listUnrevokedAuthorities(
    context.database,
    presence.workspace.id,
    onlyEnvelopeId,
  )) {
    if (await revokeAtDual(context, presence, keyId)) {
      await markAuthorityRevoked(
        context.database,
        envelopeId,
        keyId,
        context.now(),
      );
      revoked += 1;
    }
  }

  return revoked;
}

async function findKeysNamed(
  context: TenantContext,
  presence: SenderPresence,
  name: string,
): Promise<ApiKeyRead[] | null> {
  const outcome = await withSession(
    context,
    presence,
    "findApiKeys",
    { query: { limit: "10", name } },
    { read: true },
  );

  if (outcome.kind !== "ok") {
    return null;
  }

  return parseApiKeyList(outcome.json).filter((key) => key.name === name);
}

/**
 * Settles a key creation whose answer was lost, by reading. Its secret can
 * never be recovered, so a key that was made is revoked; then a new attempt,
 * under a new name, may be made. Nothing is sent again.
 */
async function settleLostAuthority(
  context: TenantContext,
  presence: SenderPresence,
  agreement: TenantAgreement,
  write: TenantWrite,
): Promise<boolean> {
  const name = authorityNameFor(agreement.businessRef, write.attempt);
  const keys = await findKeysNamed(context, presence, name);

  if (keys === null) {
    return false;
  }

  for (const key of keys) {
    if (!(await revokeAtDual(context, presence, key.id))) {
      return false;
    }
  }

  await closeRevokedAuthorityWrite(
    context.database,
    write,
    keys.length > 0
      ? "Dual made the key but it could not be relied on, so it was revoked."
      : "Reading back shows Dual made no key.",
    context.now(),
  );

  return true;
}

/** Reload the native key receipt and accept only the current network's key. */
export async function hasConfirmedAuthority(
  context: TenantContext,
  agreement: TenantAgreement,
  deadlineMs: number,
): Promise<boolean> {
  if (!agreement.authoritySealed || !agreement.authorityKeyId ||
      agreement.authorityExpiresAt === null || agreement.authorityExpiresAt <= deadlineMs) return false;
  const platform = workspaceNetwork(context.transport.bases) === "mainnet" ? "production" : "sandbox";
  const receipt = latestWrite(await readTenantWrites(context.database, agreement.envelopeId), "authority");
  return receipt?.settled === "confirmed" && receipt.resultId === agreement.authorityKeyId &&
    receipt.facts?.platform === platform &&
    openAuthority(context.key, agreement.authoritySealed, authorityBinding(agreement, agreement.authorityKeyId)) !== null;
}

/**
 * Makes sure the agreement holds a live, verified key that lasts past
 * `deadlineMs`: the one it has, or a new one created now with the sender's
 * session. Returns the agreement as it stands after.
 */
export async function ensureAuthority(
  context: TenantContext,
  presence: SenderPresence,
  agreement: TenantAgreement,
  { deadlineMs }: { deadlineMs: number },
): Promise<TenantAgreement> {
  const { database } = context;
  const platform = workspaceNetwork(context.transport.bases) === "mainnet" ? "production" : "sandbox";
  const now = context.now();
  let current = agreement;

  // Nothing is made, renewed or retired at Dual for an agreement this
  // version cannot account for.
  tenantRecordOf(agreement);

  if (current.authoritySealed && current.authorityKeyId) {
    if (await hasConfirmedAuthority(context, current, deadlineMs)) return current;

    // Unusable (the workspace secret changed, or it ends too soon): retired
    // here and at Dual before another is made.
    await retireAuthority(context, presence, current);
    current =
      (await readTenantAgreement(database, current.envelopeId)) ?? current;
  }

  const writes = await readTenantWrites(database, current.envelopeId);
  const previous = latestWrite(writes, "authority");

  if (
    previous &&
    previous.settled === null &&
    previous.dispatch !== "rejected"
  ) {
    if (previous.dispatch === "none") {
      await abandonTenantWrite(database, previous, "Never sent.", now);
    } else if (
      !(await settleLostAuthority(context, presence, current, previous))
    ) {
      throw new TenantError(
        "dual_uncertain",
        "An earlier request for this agreement's Dual key has not been settled yet. Nothing was sent again; try again in a moment.",
        503,
      );
    }
  }

  const attempt = (previous?.attempt ?? 0) + 1;
  const ttlHours = authorityLifetimeHours(deadlineMs, now);
  const name = authorityNameFor(current.businessRef, attempt);
  const body = {
    name,
    permissions: AUTHORITY_PERMISSIONS,
    ttl_hours: ttlHours,
  };
  const write = await openTenantWrite(database, {
    credential: "session",
    envelopeId: current.envelopeId,
    now,
    requestSha256: sha256Hex(canonicalJson(body)),
    step: "authority",
  });

  if (!write || write.attempt !== attempt) {
    throw new TenantError(
      "conflict",
      "Another request is creating this agreement's Dual key right now.",
      409,
    );
  }

  if (!(await claimTenantWrite(database, write, now))) {
    throw new TenantError(
      "conflict",
      "Another request is creating this agreement's Dual key right now.",
      409,
    );
  }

  const outcome = await withSession(
    context,
    presence,
    "createApiKey",
    { body },
    { read: false },
  );
  const at = context.now();

  if (outcome.kind !== "ok") {
    const definite =
      outcome.kind === "refused" ||
      outcome.kind === "unauthenticated" ||
      outcome.kind === "rate_limited" ||
      outcome.kind === "unavailable";

    await recordTenantDispatch(
      database,
      write,
      {
        dispatch: definite ? "rejected" : "uncertain",
        httpStatus: outcome.status,
        problem: `HTTP ${String(outcome.status ?? "none")}`,
        resultId: null,
      },
      at,
    );

    if (definite) {
      await settleTenantWriteNotApplied(
        database,
        write,
        "Dual made no key.",
        at,
      );
    } else {
      await settleLostAuthority(context, presence, current, {
        ...write,
        dispatch: "uncertain",
      });
    }

    throw outcomeError(outcome, "creating this agreement's Dual key");
  }

  let created: ReturnType<typeof parseCreatedApiKey>;

  try {
    created = parseCreatedApiKey(outcome.json);
  } catch (error) {
    await recordTenantDispatch(
      database,
      write,
      {
        dispatch: "uncertain",
        httpStatus: outcome.status,
        problem: "the answer could not be read",
        resultId: null,
      },
      at,
    );
    await settleLostAuthority(context, presence, current, {
      ...write,
      dispatch: "uncertain",
    });
    throw error;
  }

  // Sealed before anything else happens to it. The plaintext lives only in
  // this request's memory from here on.
  const expiresAt = now + ttlHours * HOUR_MS;
  const sealed = sealAuthority(
    context.key,
    created.secret,
    authorityBinding(current, created.id),
  );

  await recordTenantDispatch(
    database,
    write,
    {
      dispatch: "accepted",
      httpStatus: outcome.status,
      problem: null,
      resultId: created.id,
    },
    at,
  );

  // Keep the secret in request memory until the selected gateway confirms
  // the same key, platform, exact permission and deadline.
  const keys = await findKeysNamed(context, presence, name);
  const read = keys?.length === 1 ? keys[0] : undefined;
  const problems: string[] = [];

  if (!keys) {
    problems.push("the key could not be read back");
  } else if (!read || read.id !== created.id) {
    problems.push("Dual does not list exactly this key under its name");
  } else {
    const verifiedPlatform =
      platform === "production"
        ? read.platform
        : (read.platform ?? created.platform);
    if (
      (created.platform !== null && created.platform !== platform) ||
      verifiedPlatform !== platform
    ) {
      problems.push(
        `the key does not belong to the selected Dual ${platform} platform`,
      );
    }

    if (!exactlyTheAuthorityPermissions(read.permissions)) {
      problems.push("the key does not carry exactly the permission asked for");
    }

    if (
      read.expiresAt === null ||
      read.expiresAt > expiresAt + EXPIRY_LEEWAY_MS ||
      read.expiresAt <= deadlineMs
    ) {
      problems.push("the key does not end when asked");
    }
  }

  if (read && problems.length === 0) {
    const kept = await withTransaction(async (tx) => {
      if (
        !(await setAuthority(tx, current.envelopeId, {
          expiresAt,
          keyId: created.id,
          name,
          now: at,
          sealed,
        }))
      )
        return false;
      const confirmed = await confirmTenantWrite(
        tx,
        write,
        {
          resultId: created.id,
          facts: {
            expires_at: read.expiresAt,
            key_id: created.id,
            name,
            permissions: AUTHORITY_PERMISSIONS,
            platform,
            ttl_hours: ttlHours,
          },
        },
        context.now(),
      );
      if (!confirmed)
        throw new TenantError(
          "conflict",
          "The authority check changed. Reopen this agreement to reconcile it.",
          409,
        );
      return true;
    }, database);
    if (!kept) problems.push("the key could not be bound to this agreement");
  }

  if (problems.length > 0) {
    if (!(await revokeAtDual(context, presence, created.id))) {
      throw new TenantError(
        "dual_uncertain",
        "The Dual key could not be verified. Its revocation is awaiting confirmation.",
        503,
      );
    }
    await closeRevokedAuthorityWrite(
      database,
      write,
      `Read back: ${problems.join("; ")}. The key was revoked.`,
      context.now(),
    );
    throw new TenantError(
      "mismatch",
      `The Dual key did not pass verification (${problems.join("; ")}). It was revoked.`,
      409,
    );
  }

  return (await readTenantAgreement(database, current.envelopeId))!;
}
