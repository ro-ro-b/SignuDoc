import { pilotAllowsWorkspace } from "./protocol.ts";
import { guardEnterpriseMember } from "./enterprise.ts";
import { displayAmount, type DisplayAmount } from "./amount.ts";
import { callDual, type DualOperationName } from "./client.ts";
import { consoleUrlFor } from "./config.ts";
import {
  hasAcceptedOwnerMembership,
  parseActions,
  parseBalance,
  parseDualTime,
  parseFaucetStatus,
  parseObjects,
  parseOrganization,
  parseRole,
  parseTemplates,
  type DualActionSummary,
  type DualObjectSummary,
  type DualPermissions,
  type DualTemplateSummary,
  type FaucetStatus,
} from "./contract.ts";
import {
  DUAL_MAINNET_ORIGIN,
  DUAL_NETWORK_HOST,
  DUAL_NETWORK_NAME,
  TEST_CURRENCY,
  WorkspaceError,
  workspaceNetwork,
  type WorkspaceBases,
} from "./protocol.ts";
import { confirmMembership } from "./members.ts";
import {
  freshAccess,
  loadSession,
  type LoadedSession,
  type WorkspaceContext,
  type WorkspaceSession,
} from "./session.ts";
import {
  listClaims,
  readWorkspace,
  type WorkspaceRole,
  type WorkspaceRow,
} from "./store.ts";
import { claimView, type ClaimView } from "./faucet-view.ts";

// The signed-in person's console for their own organization. Everything is
// read live from Dual with the session's own token, scoped to the
// workspace's organization: identity reads from Dual's API, everything on
// the network from Dual Sandbox. Nothing here can name another
// organization: the id comes from the workspace record, never the request.
//
// Each part loads on its own and says honestly why it could not: Dual
// answers 401 for "not allowed" as well as for an expired token, so after
// one refresh a second 401 is reported as "your role cannot see this".

export type SectionState<T> =
  | { data: T; state: "ok" }
  | { message: string; state: "forbidden" | "unavailable" };

export type NetworkView = { currency: string; host: string; name: string };

export type OrganizationView = {
  createdAt: number | null;
  fqdn: string | null;
  id: string;
  name: string;
  role: string | null;
};

export type FaucetView = {
  amount: DisplayAmount;
  eligible: boolean;
  nextClaimAt: number | null;
};

export type ActionView = {
  affectedObjects: number;
  createdAt: number | null;
  fee: DisplayAmount | null;
  id: string;
  name: string;
  status: string;
};

export type ObjectView = {
  createdAt: number | null;
  description: string | null;
  id: string;
  modifiedAt: number | null;
  name: string | null;
  owner: string | null;
  templateId: string | null;
};

export type TemplateView = {
  actions: number;
  createdAt: number | null;
  id: string;
  modifiedAt: number | null;
  name: string;
};

export type WorkspaceIdentity = {
  /** The signed-in person's own account, never the owner's for a member. */
  account: { address: string | null; email: string };
  consoleUrl: string;
  network: NetworkView;
  role: WorkspaceRole;
  workspace: {
    fqdn: string;
    id: string;
    name: string;
    organizationId: string;
  };
};

export type SetupItem = {
  done: boolean | null;
  id: "account" | "funded" | "object" | "organization" | "template";
  label: string;
};

export type OverviewData = WorkspaceIdentity & {
  balance: SectionState<DisplayAmount>;
  faucet: SectionState<FaucetView>;
  organization: SectionState<OrganizationView>;
  permissions: SectionState<DualPermissions & { role: string }>;
  readAt: number;
  recentActions: SectionState<ActionView[]>;
  setup: SetupItem[];
};

export type FundingData = WorkspaceIdentity & {
  balance: SectionState<DisplayAmount>;
  claims: ClaimView[];
  faucet: SectionState<FaucetView>;
  permissions: SectionState<DualPermissions & { role: string }>;
  readAt: number;
};

export type ListData<T> = WorkspaceIdentity & {
  items: SectionState<T[]>;
  readAt: number;
};

/** The organization and its four read-only Mainnet sections. */
export type MainnetWorkspaceData = WorkspaceIdentity & {
  balance: SectionState<DisplayAmount>;
  recentActions: SectionState<ActionView[]>;
  objects: SectionState<ObjectView[]>;
  templates: SectionState<TemplateView[]>;
  readAt: number;
};

export const CONSOLE_SECTIONS = [
  "overview",
  "funding",
  "activity",
  "objects",
  "templates",
] as const;

export type ConsoleSection = (typeof CONSOLE_SECTIONS)[number];

export function isConsoleSection(value: unknown): value is ConsoleSection {
  return (
    typeof value === "string" &&
    (CONSOLE_SECTIONS as readonly string[]).includes(value)
  );
}

export const NETWORK: NetworkView = {
  currency: TEST_CURRENCY,
  host: DUAL_NETWORK_HOST,
  name: DUAL_NETWORK_NAME,
};

function networkView(bases: WorkspaceBases): NetworkView {
  return workspaceNetwork(bases) === "mainnet"
    ? { currency: "DUAL", host: new URL(DUAL_MAINNET_ORIGIN).host, name: "Dual Mainnet" }
    : NETWORK;
}

export type BoundWorkspace = WorkspaceRow & { organizationId: string };

export type WorkspaceViewer = {
  role: WorkspaceRole;
  session: LoadedSession;
  workspace: BoundWorkspace;
};

/** The signed-in session and its workspace, read here only. */
async function loadBound<T extends WorkspaceSession>(
  context: WorkspaceContext,
  session: T | null,
): Promise<{ session: T; workspace: BoundWorkspace }> {
  if (!session) {
    throw new WorkspaceError(
      "session_required",
      "Sign in to your workspace.",
      401,
    );
  }

  const workspace =
    session.row.stage === "active" && session.row.workspaceId
      ? await readWorkspace(context.database, session.row.workspaceId)
      : null;

  // An owner's session is the workspace's own account; a member's never is.
  if (
    !workspace ||
    workspace.status !== "active" ||
    !workspace.organizationId ||
    (session.row.role === "owner") !==
      (workspace.walletId === session.row.walletId)
  ) {
    throw new WorkspaceError(
      "wrong_step",
      "Finish setting up your workspace first.",
      409,
    );
  }

  if (!pilotAllowsWorkspace(context.transport.bases, workspace.organizationId)) {
    throw new WorkspaceError("forbidden", "This private Mainnet installation is open to the invited organization.", 403);
  }

  // The token must be the one Dual issued for this organization.
  if (session.row.accessOrgId !== workspace.organizationId) {
    throw new WorkspaceError(
      "credential_scope",
      "This session is not signed in to your organization. Sign in again.",
      401,
    );
  }

  return {
    session,
    workspace: { ...workspace, organizationId: workspace.organizationId },
  };
}

/**
 * The workspace's owner and nobody else: everything that changes the
 * workspace, invites, funds, or reads its organization's Dual tools.
 */
export async function requireActiveWorkspace(
  context: WorkspaceContext,
  token: string | null,
): Promise<{ session: LoadedSession; workspace: BoundWorkspace }> {
  return requireActiveOwnerSession(context, await loadSession(context, token));
}

/** Both a browser and a validated grant must resolve the same active, scoped owner. */
export async function requireActiveOwnerSession<T extends WorkspaceSession>(
  context: WorkspaceContext,
  session: T | null,
): Promise<{ session: T; workspace: BoundWorkspace }> {
  const bound = await loadBound(context, session);

  if (bound.session.row.role !== "owner") {
    throw new WorkspaceError(
      "forbidden",
      "Only the workspace's owner can do this.",
      403,
    );
  }

  return bound;
}

/**
 * Its owner, or a teammate Dual says, right now and with the teammate's own
 * token, is an accepted member of the workspace's organization.
 */
export async function requireWorkspaceViewer(
  context: WorkspaceContext,
  token: string | null,
): Promise<WorkspaceViewer> {
  const { session, workspace } = await loadBound(context, await loadSession(context, token));

  if (session.row.role === "owner") {
    return { role: "owner", session, workspace };
  }

  const proved = await confirmMembership(context, session, workspace);
  await guardEnterpriseMember(context, workspace, proved);
  return { role: "member", session: proved, workspace };
}

/** For the OIDC challenge routes only. Grants no access to workspace data. */
export async function requireEnterpriseChallengeMember(
  context: WorkspaceContext,
  token: string | null,
) {
  const { session, workspace } = await loadBound(context, await loadSession(context, token));
  if (session.row.role !== "member" || workspace.enterprisePolicy == null) {
    throw new WorkspaceError("forbidden", "This session has no enterprise sign-in.", 403);
  }
  return { session: await confirmMembership(context, session, workspace), workspace };
}

/**
 * One request's access to Dual for the workspace: the token is refreshed at
 * most once per request on a 401, however many reads run at once.
 */
export class WorkspaceAccess {
  private readonly context: WorkspaceContext;
  private session: WorkspaceSession;
  private retried: Promise<WorkspaceSession> | null = null;
  readonly organizationId: string;

  constructor(
    context: WorkspaceContext,
    session: WorkspaceSession,
    organizationId: string,
  ) {
    this.context = context;
    this.session = session;
    this.organizationId = organizationId;
  }

  static async open(
    context: WorkspaceContext,
    session: WorkspaceSession,
    workspace: BoundWorkspace,
  ): Promise<WorkspaceAccess> {
    return new WorkspaceAccess(
      context,
      await freshAccess(context, session),
      workspace.organizationId,
    );
  }

  credential() {
    const token = this.session.secrets.accessToken;

    if (!token) {
      throw new WorkspaceError("session_ended", "Sign in again.", 401);
    }

    return {
      kind: "access" as const,
      organizationId: this.organizationId,
      token,
    };
  }

  /** Refreshes once for this request, shared by every read that needs it. */
  async refreshOnce(): Promise<boolean> {
    if (!this.retried) {
      this.retried = freshAccess(this.context, this.session, { force: true });
    }

    try {
      this.session = await this.retried;
      return true;
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "session_ended") {
        throw error;
      }

      return false;
    }
  }

  /** A read for one part of the console, reported as a section state. */
  async read<T>(
    operation: DualOperationName,
    input: { params?: Record<string, string>; query?: Record<string, string> },
    parse: (json: unknown) => T,
    what: string,
  ): Promise<SectionState<T>> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await callDual(
        operation,
        { ...input, credential: this.credential() },
        this.context.transport,
      );

      if (outcome.kind === "ok") {
        try {
          return { data: parse(outcome.json), state: "ok" };
        } catch {
          return {
            message: `Dual answered with ${what} this console does not recognise.`,
            state: "unavailable",
          };
        }
      }

      if (outcome.kind === "unauthenticated" && attempt === 0) {
        if (await this.refreshOnce()) {
          continue;
        }
      }

      if (outcome.kind === "unauthenticated" || outcome.status === 403) {
        return {
          message: `Your role in this organization cannot see ${what}.`,
          state: "forbidden",
        };
      }

      if (outcome.kind === "rate_limited") {
        return {
          message: `Dual is busy, so ${what} could not be read. Refresh in a moment.`,
          state: "unavailable",
        };
      }

      if (outcome.status === 404) {
        return {
          message: `${what[0]?.toUpperCase() ?? ""}${what.slice(1)} is not available on ${networkView(this.context.transport.bases).name}.`,
          state: "unavailable",
        };
      }

      return {
        message: `${networkView(this.context.transport.bases).name} could not be reached for ${what}. Refresh to try again.`,
        state: "unavailable",
      };
    }

    return {
      message: `Your role in this organization cannot see ${what}.`,
      state: "forbidden",
    };
  }
}

export function identityFor(
  context: WorkspaceContext,
  session: WorkspaceSession,
  workspace: BoundWorkspace,
  role: WorkspaceRole = "owner",
): WorkspaceIdentity {
  return {
    account: {
      address:
        role === "owner"
          ? (workspace.walletAddress ?? session.secrets.walletAddress)
          : session.secrets.walletAddress,
      email: session.secrets.email,
    },
    consoleUrl: consoleUrlFor(context.config, workspace.organizationId),
    network: networkView(context.transport.bases),
    role,
    workspace: {
      fqdn: workspace.fqdn,
      id: workspace.id,
      name: workspace.organizationName,
      organizationId: workspace.organizationId,
    },
  };
}

export function toFaucetView(status: FaucetStatus): FaucetView {
  return {
    amount: displayAmount(status.amount),
    eligible: status.eligible,
    nextClaimAt: status.nextClaimAt,
  };
}

function toActionView(action: DualActionSummary): ActionView {
  return {
    affectedObjects: action.affectedObjects,
    createdAt: parseDualTime(action.createdAt),
    fee: action.feeBaseUnits ? displayAmount(action.feeBaseUnits) : null,
    id: action.id,
    name: action.name,
    status: action.status,
  };
}

function toObjectView(object: DualObjectSummary): ObjectView {
  return {
    createdAt: parseDualTime(object.createdAt),
    description: object.description,
    id: object.id,
    modifiedAt: parseDualTime(object.modifiedAt),
    name: object.name,
    owner: object.owner,
    templateId: object.templateId,
  };
}

function toTemplateView(template: DualTemplateSummary): TemplateView {
  return {
    actions: template.actions,
    createdAt: parseDualTime(template.createdAt),
    id: template.id,
    modifiedAt: parseDualTime(template.modifiedAt),
    name: template.name,
  };
}

/** The selected view has no influence on this installation's sending context. */
export async function readMainnetWorkspace(
  context: WorkspaceContext,
  token: string | null,
): Promise<MainnetWorkspaceData> {
  const { workspace, session } = await requireActiveWorkspace(context, token);
  const mainnet: WorkspaceContext = {
    ...context,
    transport: {
      ...context.transport,
      bases: { ...context.transport.bases, network: "mainnet" },
    },
  };
  const access = await WorkspaceAccess.open(mainnet, session, workspace);
  const params = { organizationId: workspace.organizationId };
  const [org, role] = await Promise.all([
    access.read("readOrganization", { params }, parseOrganization, "your organization"),
    access.read("readMyRole", { params }, parseRole, "your role"),
  ]);
  if (org.state === "unavailable" || role.state === "unavailable") {
    throw new WorkspaceError("dual_unavailable", "Dual could not confirm access to this organization. Try again.", 503);
  }
  if (
    org.state !== "ok" ||
    role.state !== "ok" ||
    org.data.id !== workspace.organizationId ||
    session.row.walletId !== workspace.walletId ||
    (org.data.ownerId !== null && org.data.ownerId !== workspace.walletId) ||
    (org.data.ownerId === null && org.data.members !== null &&
      !hasAcceptedOwnerMembership(org.data, workspace.walletId)) ||
    role.data.name !== "owner"
  ) {
    throw new WorkspaceError("forbidden", "Only the confirmed owner can open this organization's Mainnet workspace.", 403);
  }
  const query = { limit: "10" };
  const [balance, recentActions, objects, templates] = await Promise.all([
    access.read("readBalance", { params }, (json) => displayAmount(parseBalance(json)), "the balance"),
    access.read("listActions", { query }, (json) => parseActions(json).map(toActionView), "recent actions"),
    access.read("listObjects", { query }, (json) => parseObjects(json).map(toObjectView), "objects"),
    access.read("listTemplates", { query: { ...query, org_id: workspace.organizationId } },
      (json) => parseTemplates(json).map(toTemplateView), "templates"),
  ]);
  return { ...identityFor(mainnet, session, workspace), balance, recentActions, objects, templates, readAt: context.now() };
}

function faucetSection(context: WorkspaceContext, access: WorkspaceAccess, organizationId: string): Promise<SectionState<FaucetView>> {
  if (workspaceNetwork(context.transport.bases) === "mainnet") {
    return Promise.resolve({ state: "unavailable", message: "Dual Mainnet has no faucet." });
  }
  return access.read("readFaucet", { params: { organizationId } }, (json) => toFaucetView(parseFaucetStatus(json)), "the faucet");
}

export type ConsolePresence = { access: WorkspaceAccess; session: WorkspaceSession; workspace: BoundWorkspace };

async function consolePresence(context: WorkspaceContext, token: string | null): Promise<ConsolePresence> {
  const { session, workspace } = await requireActiveWorkspace(context, token);
  return {session, workspace, access: await WorkspaceAccess.open(context, session, workspace)};
}

export async function readOverview(
  context: WorkspaceContext,
  token: string | null,
): Promise<OverviewData> {
  return readOverviewForActor(context, await consolePresence(context, token));
}

export async function readOverviewForActor(
  context: WorkspaceContext,
  actor: ConsolePresence,
): Promise<OverviewData> {
  const { session, workspace: bound, access } = actor;
  const organizationId = bound.organizationId;
  const params = { organizationId };
  const [
    organization,
    permissions,
    balance,
    faucet,
    recentActions,
    anyTemplate,
    anyObject,
  ] = await Promise.all([
    access.read(
      "readOrganization",
      { params },
      (json) => {
        const read = parseOrganization(json);

        if (read.id !== organizationId) {
          throw new Error("another organization");
        }

        const member = read.members?.find(
          (candidate) => candidate.walletId === bound.walletId,
        );

        return {
          createdAt: parseDualTime(read.createdAt),
          fqdn: read.fqdn,
          id: read.id,
          name: read.name,
          role:
            read.ownerId === bound.walletId
              ? "owner"
              : (member?.roleName ?? null),
        } satisfies OrganizationView;
      },
      "your organization",
    ),
    access.read(
      "readMyRole",
      { params },
      (json) => {
        const role = parseRole(json);

        return { ...role.permissions, role: role.name };
      },
      "your permissions",
    ),
    access.read(
      "readBalance",
      { params },
      (json) => displayAmount(parseBalance(json)),
      "the balance",
    ),
    faucetSection(context, access, organizationId),
    access.read(
      "listActions",
      { query: { limit: "5" } },
      (json) => parseActions(json).map(toActionView),
      "recent actions",
    ),
    access.read(
      "listTemplates",
      { query: { limit: "1" } },
      (json) => parseTemplates(json).length > 0,
      "templates",
    ),
    access.read(
      "listObjects",
      { query: { limit: "1" } },
      (json) => parseObjects(json).length > 0,
      "objects",
    ),
  ]);

  const known = (section: SectionState<boolean>) =>
    section.state === "ok" ? section.data : null;

  return {
    ...identityFor(context, session, bound),
    balance,
    faucet,
    organization,
    permissions,
    readAt: context.now(),
    recentActions,
    setup: [
      { done: true, id: "account", label: "Email confirmed with Dual" },
      {
        done: true,
        id: "organization",
        label: "Organization created, owned by you, and switched into",
      },
      {
        done:
          balance.state === "ok"
            ? !balance.data.zero && !balance.data.negative
            : null,
        id: "funded",
        label: workspaceNetwork(context.transport.bases) === "mainnet" ? "Mainnet balance funded with DUAL" : `Sandbox balance funded with ${TEST_CURRENCY}`,
      },
      {
        done: known(anyTemplate),
        id: "template",
        label: "First template designed (in Dual Console)",
      },
      {
        done: known(anyObject),
        id: "object",
        label: "First object minted",
      },
    ],
  };
}

export async function readFunding(
  context: WorkspaceContext,
  token: string | null,
): Promise<FundingData> {
  return readFundingForActor(context, await consolePresence(context, token));
}

export async function readFundingForActor(
  context: WorkspaceContext,
  actor: ConsolePresence,
): Promise<FundingData> {
  const { session, workspace: bound, access } = actor;
  const params = { organizationId: bound.organizationId };
  const [balance, faucet, permissions, claims] = await Promise.all([
    access.read(
      "readBalance",
      { params },
      (json) => displayAmount(parseBalance(json)),
      "the balance",
    ),
    faucetSection(context, access, bound.organizationId),
    access.read(
      "readMyRole",
      { params },
      (json) => {
        const role = parseRole(json);

        return { ...role.permissions, role: role.name };
      },
      "your permissions",
    ),
    workspaceNetwork(context.transport.bases) === "mainnet" ? [] : listClaims(context.database, bound.id, 10),
  ]);

  return {
    ...identityFor(context, session, bound),
    balance,
    claims: claims.map(claimView),
    faucet,
    permissions,
    readAt: context.now(),
  };
}

export async function readList(
  context: WorkspaceContext,
  token: string | null,
  section: "activity" | "objects" | "templates",
): Promise<ListData<ActionView | ObjectView | TemplateView>> {
  return readListForActor(context, await consolePresence(context, token), section);
}

export async function readListForActor(
  context: WorkspaceContext,
  actor: ConsolePresence,
  section: "activity" | "objects" | "templates",
): Promise<ListData<ActionView | ObjectView | TemplateView>> {
  const { session, workspace: bound, access } = actor;
  const query = { limit: "25" };
  const items =
    section === "activity"
      ? await access.read(
          "listActions",
          { query },
          (json) => parseActions(json).map(toActionView),
          "actions",
        )
      : section === "objects"
        ? await access.read(
            "listObjects",
            { query },
            (json) => parseObjects(json).map(toObjectView),
            "objects",
          )
        : await access.read(
            "listTemplates",
            { query },
            (json) => parseTemplates(json).map(toTemplateView),
            "templates",
          );

  return {
    ...identityFor(context, session, bound),
    items,
    readAt: context.now(),
  };
}
