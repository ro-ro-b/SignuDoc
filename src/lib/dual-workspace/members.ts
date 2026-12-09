import { pilotAllowsWorkspace } from "./protocol.ts";
import { createHash } from "node:crypto";

import { callDual } from "./client.ts";
import type { BoundWorkspace } from "./console.ts";
import {
  accessTokenExpiry,
  parseInviteAccept,
  type DualTokens,
} from "./contract.ts";
import { dualFailure, proveMembership, type FlowResult } from "./flow.ts";
import {
  DUAL_ID_PATTERN,
  DUAL_IDENTITY_ORIGIN,
  SESSION_LIMITS,
  WorkspaceError,
} from "./protocol.ts";
import {
  createSession,
  endSession,
  freshAccess,
  loadSession,
  sessionEnded,
  type LoadedSession,
  type WorkspaceContext,
} from "./session.ts";
import {
  claimJoin,
  readActiveWorkspacesByOrganization,
  settleJoin,
  type WorkspaceRow,
} from "./store.ts";

// Joining a workspace with the link from Dual's invitation email, and
// keeping a teammate's access honest afterwards.
//
// Dual emails a link to its Console's invitation page. SignuDoc takes the
// same invitation details and calls the acceptance endpoint on the user's
// click. The endpoint creates the account if needed.
//
// - never opens it by itself: the person pastes it and presses Join, and it
//   travels in the body of a same-origin POST, never in an address;
// - takes only the organization id, the member id and the token out of it,
//   and sends them to Dual's fixed endpoint, never to the link's own host;
// - checks the organization belongs to an active workspace here BEFORE the
//   link is used, and records the use first, so that it is sent at most
//   once and never again after an unclear answer;
// - identifies one attempt by a digest of the IDs and the opaque token.
//   The link and token stay out of persistent storage and logs.
// - keeps Dual's tokens only once Dual has shown, with them, that the
//   account is verified and an accepted member of exactly that
//   organization, with the role "member". Otherwise they are signed out.

export type InvitationLink = {
  memberId: string;
  organizationId: string;
  token: string;
};

const INVITATION_LINK_MAX = 2048;
const CONSOLE_INVITATION_ORIGIN = "https://console.dual.network";
/** Opaque to this app; URL-safe or base64 characters, of a sane length. */
const INVITATION_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{16,1024}$/;

/** The parts of a Dual invitation link, or null for anything else. */
export function parseInvitationLink(value: unknown): InvitationLink | null {
  if (typeof value !== "string") {
    return null;
  }

  const text = value.trim();

  if (
    text.length > INVITATION_LINK_MAX ||
    !text.startsWith("https://") ||
    /[\s\\#]/.test(text)
  ) {
    return null;
  }

  let url: URL;

  try {
    url = new URL(text);
  } catch {
    return null;
  }

  const consoleLink =
    url.origin === CONSOLE_INVITATION_ORIGIN && url.pathname === "/invite";
  const apiOrganizationId =
    url.origin === DUAL_IDENTITY_ORIGIN
      ? /^\/organizations\/([0-9a-f]{24})\/invite$/.exec(url.pathname)?.[1]
      : undefined;
  const organizationId = consoleLink
    ? url.searchParams.get("org_id")
    : apiOrganizationId;
  const memberId = url.searchParams.get("member_id");
  const token = url.searchParams.get("token");
  const keys = [...url.searchParams.keys()];
  const allowedKeys = consoleLink
    ? ["org_id", "member_id", "token", "org_name", "onboarding"]
    : ["member_id", "token"];

  if (
    !text.startsWith(`${url.origin}${url.pathname}?`) ||
    url.username ||
    url.password ||
    new Set(keys).size !== keys.length ||
    keys.some((key) => !allowedKeys.includes(key)) ||
    !organizationId ||
    !DUAL_ID_PATTERN.test(organizationId) ||
    !memberId ||
    !DUAL_ID_PATTERN.test(memberId) ||
    !token ||
    !INVITATION_TOKEN_PATTERN.test(token)
  ) {
    return null;
  }

  return { memberId, organizationId, token };
}

/** What this app records about a link: never the link or its token. */
export function invitationLinkKey(link: InvitationLink): string {
  return createHash("sha256")
    .update(`${link.organizationId}:${link.memberId}:${link.token}`)
    .digest("hex");
}

function unusable(message: string, status = 409): WorkspaceError {
  return new WorkspaceError("invite_unusable", message, status, {
    detail: { recovery: "sign-in" },
  });
}

const UNCERTAIN =
  "Dual did not confirm whether it accepted the invitation, so this link will not be used again here. If you joined, sign in with your email and your workspace opens.";

/**
 * Join, on the person's own click: the link from the invitation email is
 * accepted at Dual once, the membership proved, and a member's session
 * opened in the same workspace as its owner's.
 */
export async function joinWithInvitation(
  context: WorkspaceContext,
  token: string | null,
  input: { confirm: unknown; link: unknown },
): Promise<FlowResult> {
  const link = parseInvitationLink(input.link);

  if (!link) {
    throw new WorkspaceError(
      "invalid_request",
      "That is not a link from a Dual invitation email. Copy the whole link from the email and paste it here.",
      400,
      {
        detail: {
          fieldErrors: { link: "Paste the link from the invitation email." },
        },
      },
    );
  }

  if (!pilotAllowsWorkspace(context.transport.bases, link.organizationId)) {
    throw new WorkspaceError("forbidden", "This private Mainnet installation is open to the invited organization.", 403);
  }

  if (input.confirm !== true) {
    throw new WorkspaceError(
      "invalid_request",
      "Press Join to accept the invitation.",
      400,
    );
  }

  // Which workspace first: a link for anything else is never used.
  const [workspace] = await readActiveWorkspacesByOrganization(
    context.database,
    [link.organizationId],
  );

  if (!workspace?.organizationId) {
    throw new WorkspaceError(
      "not_found",
      "This invitation is not for a workspace on this site, or that workspace is not available now. The link was not used; ask the person who invited you.",
      404,
    );
  }

  const existing = await loadSession(context, token);

  if (existing?.row.stage === "active") {
    throw new WorkspaceError(
      "already_active",
      "You are signed in to a workspace in this browser. Sign out first, then join; the link was not used.",
      409,
    );
  }

  const linkKey = invitationLinkKey(link);

  if (
    !(await claimJoin(context.database, {
      linkKey,
      now: context.now(),
      workspaceId: workspace.id,
    }))
  ) {
    throw unusable(
      "This invitation link was already used here. If you joined, sign in with your email to open the workspace.",
    );
  }

  if (existing) {
    await endSession(context, existing, { signOutAtDual: true });
  }

  const outcome = await callDual(
    "confirmInvite",
    {
      credential: { kind: "none" },
      params: { organizationId: link.organizationId },
      query: { member_id: link.memberId, token: link.token },
    },
    context.transport,
  );

  if (outcome.kind !== "ok") {
    // Busy or unreachable before Dual acted: the same link may be tried
    // again. Anything else is final here.
    const notApplied =
      outcome.kind === "rate_limited" || outcome.kind === "unavailable";

    await settleJoin(context.database, linkKey, {
      httpStatus: outcome.status,
      now: context.now(),
      state: notApplied
        ? "not_applied"
        : outcome.kind === "uncertain"
          ? "uncertain"
          : "refused",
    });

    if (notApplied) {
      throw dualFailure(outcome, "accept the invitation");
    }

    throw unusable(
      outcome.kind === "uncertain"
        ? UNCERTAIN
        : "Dual did not accept this link: it may have expired (invitations last seven days) or been used already. If you joined before, sign in with your email; otherwise ask for a new invitation.",
    );
  }

  let tokens: DualTokens;

  try {
    tokens = parseInviteAccept(outcome.json);
  } catch {
    await settleJoin(context.database, linkKey, {
      httpStatus: outcome.status,
      now: context.now(),
      state: "uncertain",
    });
    throw unusable(UNCERTAIN, 502);
  }

  await settleJoin(context.database, linkKey, {
    httpStatus: outcome.status,
    now: context.now(),
    state: "accepted",
  });

  try {
    return await openMemberSession(context, workspace, tokens);
  } catch (error) {
    // Not kept: Dual's session for these tokens ends here as well.
    await callDual(
      "signOut",
      { credential: { kind: "refresh", token: tokens.refreshToken } },
      context.transport,
    ).catch(() => undefined);

    const reason =
      error instanceof WorkspaceError && error.code === "membership_ended"
        ? ` (${error.message})`
        : "";

    throw unusable(
      `Dual accepted the invitation, but SignuDoc could not confirm your membership yet${reason}. Sign in with your email to check again.`,
      502,
    );
  }
}

/** The accepted invitation's tokens, proved, as a member's session. */
async function openMemberSession(
  context: WorkspaceContext,
  workspace: WorkspaceRow,
  tokens: DualTokens,
): Promise<FlowResult> {
  const organizationId = workspace.organizationId ?? "";
  const scoped = {
    kind: "access" as const,
    organizationId,
    token: tokens.accessToken,
  };
  const proof = await proveMembership(context, scoped, workspace, null);

  if (proof.kind !== "ok") {
    throw new WorkspaceError(
      "membership_ended",
      proof.kind === "denied"
        ? proof.reason.replace(/\.$/, "")
        : "Dual could not be asked",
      502,
    );
  }

  const { account } = proof;
  const memberEmail = proof.organization.members?.find(
    (member) => member.walletId === account.id,
  )?.email;
  const now = context.now();
  const session = await createSession(context, {
    accessExpiresAt: accessTokenExpiry(tokens.accessToken, now, {
      assumedMs: SESSION_LIMITS.assumedAccessMs,
      maxMs: SESSION_LIMITS.maxAccessMs,
    }),
    accessOrgId: organizationId,
    role: "member",
    secrets: {
      accessToken: tokens.accessToken,
      creationConsentAt: null,
      email: account.email ?? memberEmail ?? "",
      organizationName: null,
      ownedElsewhere: null,
      refreshToken: tokens.refreshToken,
      walletAddress: account.address,
    },
    stage: "active",
    walletId: account.id,
    workspaceId: workspace.id,
  });

  return {
    session,
    view: workspace.enterprisePolicy != null ? { step: "enterprise" } : {
      organization: { id: organizationId, name: workspace.organizationName },
      step: "active",
    },
  };
}

/**
 * On each request a teammate makes: Dual, asked with the member's own
 * token, still says this account is an accepted member of exactly this
 * workspace's organization. A membership that ended ends the session; Dual
 * being unreachable lets nothing through but keeps the session.
 */
export async function confirmMembership(
  context: WorkspaceContext,
  start: LoadedSession,
  workspace: BoundWorkspace,
): Promise<LoadedSession> {
  const walletId = start.row.walletId;

  if (!walletId) {
    throw sessionEnded();
  }

  let session = await freshAccess(context, start);

  for (let attempt = 0; ; attempt += 1) {
    const token = session.secrets.accessToken;

    if (!token) {
      throw sessionEnded();
    }

    const proof = await proveMembership(
      context,
      { kind: "access", organizationId: workspace.organizationId, token },
      workspace,
      walletId,
    );

    if (proof.kind === "ok") {
      if (workspace.enterprisePolicy != null) {
        const entries = proof.organization.members?.filter((member) => member.walletId === walletId);
        if (proof.organization.ownerId !== workspace.walletId || entries?.length !== 1 ||
            entries[0]?.roleName !== "member" || entries[0]?.inviteStatus !== "accepted") {
          throw new WorkspaceError("forbidden", "Dual did not confirm the exact enterprise member roster.", 403);
        }
      }
      return session;
    }

    if (proof.kind === "unavailable") {
      throw new WorkspaceError(
        "dual_unavailable",
        "Dual could not confirm your membership of this workspace just now. Try again in a moment.",
        503,
      );
    }

    // Dual answers 401 for an expired token too: once more, refreshed.
    if (proof.unauthenticated && attempt === 0) {
      session = await freshAccess(context, session, { force: true });
      continue;
    }

    await endSession(context, session, { signOutAtDual: true });

    throw new WorkspaceError(
      "membership_ended",
      "Your access to this workspace has ended: Dual no longer shows you as a member. If you were added again, sign in with your email.",
      401,
    );
  }
}
