import { callDual } from "./client.ts";
import {
  requireActiveWorkspace,
  WorkspaceAccess,
  type BoundWorkspace,
  type SectionState,
} from "./console.ts";
import {
  parseCreatedMember,
  parseOrganization,
  parseRole,
  type DualOrganization,
} from "./contract.ts";
import { randomId } from "./crypto.ts";
import { dualFailure, MEMBER_ROLE, normalizeEmail, sameMailbox } from "./flow.ts";
import { WorkspaceError } from "./protocol.ts";
import type { WorkspaceContext } from "./session.ts";
import {
  listInvites,
  openInvite,
  readLatestInvite,
  settleInvite,
  type InviteState,
} from "./store.ts";

// The owner's Team page: who is in the workspace, and inviting one more
// teammate by email, with the standard member role. Dual sends the
// invitation email; SignuDoc sends none.
//
// - Only the workspace's owner, signed in now, whose role at Dual allows
//   organizations.members create. The organization is the session's.
// - The role is always "member"; nothing here can ask for another.
// - One deliberate click, one POST, recorded as dispatched before it goes
//   and never repeated. An address Dual already lists (invited or joined)
//   is not invited again; an unclear answer is settled by reading the
//   members on the next click, never by sending again.

/** Invitations last this long at Dual. */
const INVITE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
/** An invitation still marked as being sent after this was interrupted. */
const IN_FLIGHT_MS = 60 * 1000;

export type TeamMember = {
  email: string | null;
  owner: boolean;
  role: string;
  status: "invited" | "joined" | "other";
};

export type TeamInvite = {
  email: string;
  sentAt: number;
  state: InviteState;
};

export type TeamData = {
  canInvite: boolean;
  invites: TeamInvite[];
  /** Null when Dual's answer did not list the members. */
  members: SectionState<TeamMember[] | null>;
  organizationName: string;
};

function teamOf(
  organization: DualOrganization,
  workspace: BoundWorkspace,
): TeamMember[] | null {
  if (organization.id !== workspace.organizationId) {
    throw new Error("another organization");
  }

  return (
    organization.members
      ?.map((member) => ({
        email: member.email,
        owner: member.walletId === workspace.walletId,
        role: member.roleName,
        status:
          member.inviteStatus === "accepted"
            ? ("joined" as const)
            : member.inviteStatus === "pending"
              ? ("invited" as const)
              : ("other" as const),
      }))
      .sort(
        (a, b) =>
          Number(b.owner) - Number(a.owner) ||
          (a.email ?? "").localeCompare(b.email ?? ""),
      ) ?? null
  );
}

export async function readTeam(
  context: WorkspaceContext,
  token: string | null,
): Promise<TeamData> {
  const { session, workspace } = await requireActiveWorkspace(context, token);
  const access = await WorkspaceAccess.open(context, session, workspace);
  return readTeamForOwner(context, { access, workspace });
}

export async function readTeamForOwner(
  context: WorkspaceContext,
  { access, workspace }: { access: WorkspaceAccess; workspace: BoundWorkspace },
): Promise<TeamData> {
  const params = { organizationId: workspace.organizationId };
  const [members, canInvite, invites] = await Promise.all([
    access.read(
      "readOrganization",
      { params },
      (json) => teamOf(parseOrganization(json), workspace),
      "the organization's members",
    ),
    access.read(
      "readMyRole",
      { params },
      (json) => parseRole(json).permissions.inviteMembers,
      "your permissions",
    ),
    listInvites(context.database, workspace.id, 20),
  ]);

  return {
    canInvite: canInvite.state === "ok" && canInvite.data,
    invites: invites.map((invite) => ({
      email: invite.email,
      sentAt: invite.dispatchedAt,
      state: invite.state,
    })),
    members,
    organizationName: workspace.organizationName,
  };
}

function refusal(message: string, status = 409, field?: string) {
  return new WorkspaceError("invalid_request", message, status, {
    detail: field ? { fieldErrors: { [field]: message } } : null,
  });
}

/** Invites one teammate, on the owner's own click. */
export async function inviteTeammate(
  context: WorkspaceContext,
  token: string | null,
  input: { consent: unknown; email: unknown; role?: unknown },
): Promise<{ email: string; message: string; state: InviteState }> {
  const email = normalizeEmail(input.email)?.toLowerCase() ?? null;

  if (!email) {
    throw refusal("Enter the teammate's email address.", 400, "email");
  }

  if (input.consent !== true) {
    throw refusal(
      "Confirm that this person expects an invitation email.",
      400,
      "consent",
    );
  }

  if (input.role !== undefined && input.role !== MEMBER_ROLE) {
    throw refusal("Teammates join with the member role.", 400);
  }

  const { session, workspace } = await requireActiveWorkspace(context, token);

  if (sameMailbox(email, session.secrets.email)) {
    throw refusal("That is your own address.", 400, "email");
  }

  const access = await WorkspaceAccess.open(context, session, workspace);
  const params = { organizationId: workspace.organizationId };
  const readMembers = () =>
    access.read(
      "readOrganization",
      { params },
      (json) => {
        const organization = parseOrganization(json);

        if (
          organization.id !== workspace.organizationId ||
          (organization.ownerId !== null &&
            organization.ownerId !== workspace.walletId)
        ) {
          throw new Error("another organization");
        }

        return organization.members;
      },
      "the organization's members",
    );
  const [role, members] = await Promise.all([
    access.read(
      "readMyRole",
      { params },
      (json) => parseRole(json),
      "your permissions",
    ),
    readMembers(),
  ]);

  if (role.state !== "ok" || members.state !== "ok") {
    throw new WorkspaceError(
      "dual_unavailable",
      "Dual could not show your permissions and the organization's members, so nobody was invited. Try again in a moment.",
      503,
    );
  }

  if (!role.data.permissions.inviteMembers) {
    throw new WorkspaceError(
      "forbidden",
      "Your role at Dual does not allow inviting members. Nobody was invited.",
      403,
    );
  }

  const listed = members.data?.find(
    (member) => member.email !== null && sameMailbox(member.email, email),
  );
  const now = context.now();
  const earlier = await readLatestInvite(context.database, workspace.id, email);
  const unsettled =
    earlier && (earlier.state === "dispatched" || earlier.state === "uncertain")
      ? earlier
      : null;

  // Reconcile an earlier dispatch by readback before processing another invitation.
  if (unsettled) {
    if (
      unsettled.state === "dispatched" &&
      now - unsettled.dispatchedAt < IN_FLIGHT_MS
    ) {
      throw refusal("An invitation to this address is being sent right now.");
    }

    if (listed) {
      await settleInvite(
        context.database,
        unsettled.id,
        ["dispatched", "uncertain"],
        { now, state: "sent" },
      );
    } else {
      throw new WorkspaceError(
        "dual_uncertain",
        "The previous invitation is still unconfirmed. Check Team for its status.",
        409,
      );
    }
  }

  if (listed) {
    throw refusal(
      listed.inviteStatus === "accepted"
        ? `${email} is already in this workspace.`
        : `${email} already has an invitation waiting. Invitations last seven days.`,
    );
  }

  // A confirmed invitation stays in effect through its original deadline.
  if (
    earlier?.state === "sent" &&
    now - earlier.dispatchedAt < INVITE_LIFETIME_MS
  ) {
    throw refusal(
      `${email} was invited from here within the last seven days, and the invitation may still be waiting. Nothing was sent again.`,
    );
  }

  const invite = await openInvite(context.database, {
    email,
    id: randomId("inv"),
    now,
    organizationId: workspace.organizationId,
    workspaceId: workspace.id,
  });

  if (!invite) {
    throw refusal("An invitation to this address is being sent right now.");
  }

  const outcome = await callDual(
    "createMember",
    {
      body: { email, role_name: MEMBER_ROLE },
      credential: access.credential(),
      params,
    },
    context.transport,
  );
  const at = context.now();

  if (outcome.kind === "ok") {
    let memberId: string | null = null;

    try {
      memberId = parseCreatedMember(outcome.json);
    } catch {
      // Dual said yes; its id is only for the record.
    }

    await settleInvite(context.database, invite.id, ["dispatched"], {
      httpStatus: outcome.status,
      memberId,
      now: at,
      state: "sent",
    });

    return {
      email,
      message: `Invitation sent to ${email}. The link is valid for seven days.`,
      state: "sent",
    };
  }

  if (outcome.kind === "uncertain") {
    await settleInvite(context.database, invite.id, ["dispatched"], {
      httpStatus: outcome.status,
      now: at,
      state: "uncertain",
    });

    const after = await readMembers();

    if (
      after.state === "ok" &&
      after.data?.some(
        (member) => member.email !== null && sameMailbox(member.email, email),
      )
    ) {
      await settleInvite(context.database, invite.id, ["uncertain"], {
        now: context.now(),
        state: "sent",
      });

      return {
        email,
        message: `An invitation to ${email} is pending. The link is valid for seven days.`,
        state: "sent",
      };
    }

    return {
      email,
      message:
        "The invitation is still unconfirmed. Refresh Team to check its status.",
      state: "uncertain",
    };
  }

  const notApplied =
    outcome.kind === "rate_limited" || outcome.kind === "unavailable";

  await settleInvite(context.database, invite.id, ["dispatched"], {
    httpStatus: outcome.status,
    now: at,
    state: notApplied ? "not_applied" : "refused",
  });

  if (outcome.kind === "refused" && outcome.status === 409) {
    throw refusal(
      "Dual says this address is already in the organization or has an invitation. Nothing new was sent.",
    );
  }

  if (outcome.kind === "refused" && [400, 422].includes(outcome.status)) {
    throw refusal("Dual did not accept this email address.", 400, "email");
  }

  if (
    outcome.kind === "unauthenticated" ||
    (outcome.kind === "refused" && outcome.status === 403)
  ) {
    throw new WorkspaceError(
      "forbidden",
      "Dual did not allow this invitation for your role. Nobody was invited.",
      403,
    );
  }

  throw dualFailure(outcome, "send the invitation");
}
