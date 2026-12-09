import {
  requireWorkspaceViewer,
  WorkspaceAccess,
} from "../dual-workspace/console.ts";
import {
  accessTokenOrganization,
  parseOrganization,
  type DualOrganization,
} from "../dual-workspace/contract.ts";
import { MEMBER_ROLE } from "../dual-workspace/flow.ts";
import { WorkspaceError } from "../dual-workspace/protocol.ts";
import type { KeptApprovalRouteStep } from "./agreement.ts";
import { identityRead, type SenderPresence } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import { parseProvedAccount, parseTenantRole } from "./contract.ts";
import { TenantError } from "./protocol.ts";

// Who may be named to approve agreements, and proving, on their own
// decision, that the person deciding is exactly that member.
//
// - The roster is the owner's: read afresh from Dual with the owner's own
//   token, never kept as a list, and only ever offering accepted members
//   with the member role, each listed once with a wallet, a membership and
//   an email. Pending, removed, duplicated and owner rows are never offered.
// - The member proves themselves with their own token only, at their own
//   decision: Dual must show, right then, their custodial, confirmed
//   account, exactly one accepted membership of exactly this organization
//   with the frozen wallet and membership, the member role, and the rights
//   to make and read templates and run actions. Their token is used for
//   nothing else.

/** A wallet or membership id as Dual gives it. */
const DUAL_REF = /^[A-Za-z0-9_-]{1,128}$/;

/** What the owner chooses from, and what a template keeps. */
export type ApproverChoice = { label: string; memberId: string; walletId: string };

/**
 * A named approver signed in to the workspace with their own session, and
 * an access token for its organization. Never the owner's.
 */
export type ApproverPresence = SenderPresence & { role: "member" };

export type ProvedApprover = {
  /** The approver's account address, lower case, as Dual shows it now. */
  address: string;
  memberId: string;
  walletId: string;
};

const unavailable = () =>
  new TenantError(
    "dual_unavailable",
    "Dual could not list your organization's members just now, so no approver can be offered or checked. Nothing was saved; try again in a moment.",
    503,
  );

function rosterOf(
  organization: DualOrganization,
  presence: SenderPresence,
): ApproverChoice[] {
  const { workspace } = presence;

  if (
    organization.id !== workspace.organizationId ||
    organization.ownerId !== workspace.walletId ||
    organization.members === null
  ) {
    throw unavailable();
  }

  const accepted = organization.members.filter(
    (member) =>
      member.inviteStatus === "accepted" &&
      member.roleName === MEMBER_ROLE &&
      member.walletId !== null &&
      member.walletId !== workspace.walletId &&
      DUAL_REF.test(member.walletId) &&
      DUAL_REF.test(member.id) &&
      typeof member.email === "string" &&
      member.email.length >= 3 &&
      member.email.length <= 320,
  );
  // A wallet or membership listed twice names no one person.
  const once = (key: (choice: (typeof accepted)[number]) => string | null) =>
    (choice: (typeof accepted)[number]) =>
      organization.members!.filter((member) => key(member) === key(choice))
        .length === 1;

  return accepted
    .filter(once((member) => member.walletId))
    .filter(once((member) => member.id))
    .map((member) => ({
      label: member.email!,
      memberId: member.id,
      walletId: member.walletId!,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** The owner's fresh roster of who can be named. Reads only. */
export async function readApprovalRoster(
  context: TenantContext,
  presence: SenderPresence,
): Promise<ApproverChoice[]> {
  let organization: DualOrganization;

  try {
    organization = parseOrganization(
      await identityRead(
        context,
        presence,
        "readOrganization",
        "your organization's members",
      ),
    );
  } catch (error) {
    // Refusals of the owner's own session say why; anything else is unread.
    if (
      error instanceof TenantError &&
      (error.code === "forbidden" || error.code === "identity_unproved")
    ) {
      throw error;
    }

    if (error instanceof WorkspaceError && error.code !== "dual_unavailable") {
      throw error;
    }

    throw unavailable();
  }

  return rosterOf(organization, presence);
}

/**
 * The member a save or a draft names, as Dual lists them right now; refused
 * when they are not an accepted member, or no longer the same membership.
 */
export async function requireRosterApprover(
  context: TenantContext,
  presence: SenderPresence,
  walletId: string,
  memberId?: string,
): Promise<ApproverChoice> {
  const found = (await readApprovalRoster(context, presence)).find(
    (choice) => choice.walletId === walletId,
  );

  if (!found || (memberId !== undefined && found.memberId !== memberId)) {
    throw new TenantError(
      "conflict",
      memberId === undefined
        ? "That person is not an accepted member of your organization right now, so they cannot approve agreements. Nothing was saved."
        : "The approver this template names is no longer an accepted member of your organization. Nothing was made; save the template again with a current member.",
      409,
    );
  }

  return found;
}

/**
 * Every member an approval route names, as Dual lists them right now, from
 * one read of the roster: refused when any is not an accepted member, or (for
 * a route already kept, which names memberships) no longer the same
 * membership. The owner's step stays the owner's; nothing falls back to them.
 */
export async function requireRosterRoute(
  context: TenantContext,
  presence: SenderPresence,
  route: ReadonlyArray<
    { kind: "owner" } | { kind: "member"; memberId?: string; walletId: string }
  >,
): Promise<KeptApprovalRouteStep[]> {
  const roster = await readApprovalRoster(context, presence);

  return route.map((step): KeptApprovalRouteStep => {
    if (step.kind === "owner") {
      return { kind: "owner" };
    }

    const found = roster.find((choice) => choice.walletId === step.walletId);

    if (!found || (step.memberId !== undefined && found.memberId !== step.memberId)) {
      throw new TenantError(
        "conflict",
        step.memberId === undefined
          ? "Someone on that approval route is not an accepted member of your organization right now, so they cannot approve agreements. Nothing was saved."
          : "An approver on this template's route is no longer an accepted member of your organization. Nothing was made; save the template again with current members.",
        409,
      );
    }

    return {
      kind: "member",
      label: found.label,
      memberId: found.memberId,
      walletId: found.walletId,
    };
  });
}

/** A wallet id given by a request, or null when it is not one. */
export function approverWalletIdOf(value: unknown): string | null {
  return typeof value === "string" && DUAL_REF.test(value) ? value : null;
}

/**
 * The signed-in teammate, proved a member by Dual on this request, with a
 * fresh access token for the organization. The workspace's owner is refused.
 */
export async function approverPresence(
  context: TenantContext,
  token: string | null,
): Promise<ApproverPresence> {
  const viewer = await requireWorkspaceViewer(context.workspace, token);

  if (viewer.role !== "member") {
    throw new TenantError(
      "forbidden",
      "Only the member named to approve an agreement decides it here. Nothing was written.",
      403,
    );
  }

  return {
    access: await WorkspaceAccess.open(
      context.workspace,
      viewer.session,
      viewer.workspace,
    ),
    role: "member",
    session: viewer.session,
    workspace: viewer.workspace,
  };
}

/**
 * Proves from Dual, now and with the approver's own token only, that they
 * are exactly the frozen approver: custodial and confirmed, holding exactly
 * one accepted membership of this organization (the frozen wallet and
 * membership, the member role), allowed to make and read templates and run
 * actions, and not the issuer. Reads only; refuses otherwise.
 */
export async function proveApprover(
  context: TenantContext,
  presence: ApproverPresence,
  expected: { issuerAddress: string; memberId: string; walletId: string },
): Promise<ProvedApprover> {
  const { session, workspace } = presence;
  const [accountJson, organizationJson, roleJson] = await Promise.all([
    identityRead(context, presence, "readAccount", "your account"),
    identityRead(context, presence, "readOrganization", "your organization"),
    identityRead(context, presence, "readMyRole", "your role"),
  ]);
  const account = parseProvedAccount(accountJson);
  const organization = parseOrganization(organizationJson);
  const role = parseTenantRole(roleJson);
  const scope = accessTokenOrganization(presence.access.credential().token);
  const listed =
    organization.members?.filter((member) => member.walletId === account.id) ??
    [];
  const membership = listed.length === 1 ? listed[0] : undefined;
  const problems: string[] = [];

  if (
    account.id !== expected.walletId ||
    account.id !== session.row.walletId ||
    account.id === workspace.walletId
  ) {
    problems.push("the session is not the approver this agreement names");
  }

  if (account.custody !== "custodial") {
    problems.push("the account is not custodial, so Dual cannot sign for it");
  }

  if (!account.emailVerified || account.disabled) {
    problems.push("the account is not confirmed, or is disabled");
  }

  if (account.address.toLowerCase() === expected.issuerAddress.toLowerCase()) {
    problems.push("the account is the issuer's own");
  }

  if (
    (scope !== null && scope !== workspace.organizationId) ||
    organization.id !== workspace.organizationId ||
    organization.ownerId !== workspace.walletId
  ) {
    problems.push("Dual answered for a different organization");
  }

  if (
    !membership ||
    membership.id !== expected.memberId ||
    membership.inviteStatus !== "accepted" ||
    membership.roleName !== MEMBER_ROLE ||
    organization.members?.filter((member) => member.id === expected.memberId)
      .length !== 1
  ) {
    problems.push(
      "Dual does not list exactly the approver's accepted membership of this organization",
    );
  }

  if (role.name !== MEMBER_ROLE) {
    problems.push("Dual does not give the account the member role");
  }

  for (const [resource, action] of [
    ["templates", "create"],
    ["templates", "read"],
    ["ebus.actions", "create"],
    ["objects", "create"],
  ] as const) {
    if (!role.can(resource, action)) {
      problems.push(`the role does not allow ${resource}.${action}`);
    }
  }

  if (problems.length > 0) {
    throw new TenantError(
      "identity_unproved",
      `Dual does not show this session as this agreement's approver: ${problems.join("; ")}. Nothing was decided.`,
      403,
    );
  }

  return {
    address: account.address.toLowerCase(),
    memberId: expected.memberId,
    walletId: account.id,
  };
}
