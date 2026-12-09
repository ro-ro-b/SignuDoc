import { z } from "zod";

import {
  BASE_UNITS_PATTERN,
  DUAL_ADDRESS_PATTERN,
  DUAL_ID_PATTERN,
  WorkspaceError,
} from "./protocol.ts";

// What this app reads from Dual's answers, checked against the generated SDK
// (DualOrg/dual-wallet snapshot e2a2a094) field by field. Only the fields
// used are kept; anything Dual adds is ignored, as its contract asks. An
// answer missing something this app relies on is refused rather than
// guessed at.
//
//   LoginOut              { wallet, access_token, refresh_token }
//   RefreshTokenOut       { access_token, refresh_token? }
//   Wallet                { id, email?, activated, email_verified, disabled, fqdn, account.address }
//   Organization          { id, fqdn?, owner_id?, name, members?[], when_created }
//   Member                { id, wallet_id?, email, invite_status, role_name }
//   ListOrganizationsOut  { organizations[], next? }
//   OrganizationSwitchOut { access_token, organization }
//   InlineObject          { id }                           a new organization or member
//   ConfirmInvite         { access_token, refresh_token }  (a wallet may come too; unused)
//   Role                  { name, permissions[{ resource, crud{read,create,update,delete} }] }
//   BalanceOut            { amount }                       base units, 18 decimals
//   SandboxFaucetStatus   { amount, eligible, next_claim_at? }
//   SandboxFaucetClaim    { amount, balance, next_claim_at }
//   ListActionLogsOut     { action_logs[], next? }
//   ListSmartObjectsOut   { objects[], items?, next? }
//   ListTemplatesOut      { templates[], next? }

const tokenSchema = z.string().min(16).max(8192);
const idSchema = z.string().regex(DUAL_ID_PATTERN);
const looseIdSchema = z.string().min(1).max(128);
const baseUnitsSchema = z.string().regex(BASE_UNITS_PATTERN);
const dateSchema = z.string().min(1).max(64);

const walletSchema = z.object({
  account: z.object({ address: z.string().regex(DUAL_ADDRESS_PATTERN) }),
  activated: z.boolean(),
  disabled: z.boolean(),
  email: z.string().max(320).optional(),
  email_verified: z.boolean(),
  fqdn: z.string().max(253).optional(),
  id: looseIdSchema,
});

const loginSchema = z.object({
  access_token: tokenSchema,
  refresh_token: tokenSchema,
  wallet: walletSchema,
});

const refreshSchema = z.object({
  access_token: tokenSchema,
  refresh_token: tokenSchema.optional(),
});

const memberSchema = z.object({
  email: z.string().max(320).optional(),
  id: looseIdSchema,
  invite_status: z.string().max(32),
  role_name: z.string().max(120),
  wallet_id: looseIdSchema.optional(),
});

const organizationSchema = z.object({
  description: z.string().max(4000).optional(),
  fqdn: z.string().max(253).optional(),
  id: idSchema,
  members: z.array(memberSchema).max(1000).optional(),
  name: z.string().min(1).max(500),
  owner_id: looseIdSchema.optional(),
  when_created: dateSchema.optional(),
});

const organizationListSchema = z.object({
  next: z.string().max(4096).nullable().optional(),
  organizations: z.array(organizationSchema).max(100),
});

const switchSchema = z.object({
  access_token: tokenSchema,
  organization: organizationSchema,
});

const createdSchema = z.object({ id: idSchema });

const inviteAcceptSchema = z.object({
  access_token: tokenSchema,
  refresh_token: tokenSchema,
});

const roleSchema = z.object({
  name: z.string().max(120),
  permissions: z
    .array(
      z.object({
        crud: z.object({
          create: z.boolean(),
          delete: z.boolean(),
          read: z.boolean(),
          update: z.boolean(),
        }),
        resource: z.string().max(120),
      }),
    )
    .max(200),
});

const balanceSchema = z.object({ amount: baseUnitsSchema });

const faucetStatusSchema = z.object({
  amount: baseUnitsSchema,
  eligible: z.boolean(),
  next_claim_at: dateSchema.nullable().optional(),
});

const faucetClaimSchema = z.object({
  amount: baseUnitsSchema,
  balance: baseUnitsSchema,
  next_claim_at: dateSchema,
});

const actionLogSchema = z.object({
  affected_objects: z.array(z.object({ id: looseIdSchema })).optional(),
  alias: z.string().max(200).optional(),
  id: looseIdSchema,
  name: z.string().max(200),
  status: z.string().max(32),
  total_fee: z.string().max(100).optional(),
  total_fee_wei: z.string().regex(BASE_UNITS_PATTERN).optional(),
  when_created: dateSchema.optional(),
});

const actionListSchema = z.object({
  action_logs: z.array(actionLogSchema).max(100),
  next: z.string().max(4096).nullable().optional(),
});

const smartObjectSchema = z.object({
  id: looseIdSchema,
  metadata: z
    .object({
      category: z.string().max(500).optional(),
      description: z.string().max(4000).optional(),
      name: z.string().max(500).optional(),
    })
    .optional(),
  owner: z.string().max(200).optional(),
  template_id: looseIdSchema.optional(),
  when_created: dateSchema.optional(),
  when_modified: dateSchema.optional(),
});

const objectListSchema = z.object({
  items: z
    .array(z.object({ object: smartObjectSchema }))
    .max(100)
    .optional(),
  next: z.string().max(4096).nullable().optional(),
  objects: z.array(smartObjectSchema).max(100).optional(),
});

const templateSchema = z.object({
  actions: z.array(z.unknown()).max(500).optional(),
  id: looseIdSchema,
  name: z.string().max(500),
  when_created: dateSchema.optional(),
  when_modified: dateSchema.optional(),
});

const templateListSchema = z.object({
  next: z.string().max(4096).nullable().optional(),
  templates: z.array(templateSchema).max(100),
});

export type DualAccount = {
  activated: boolean;
  address: string;
  disabled: boolean;
  email: string | null;
  emailVerified: boolean;
  id: string;
};

export type DualTokens = { accessToken: string; refreshToken: string };

export type DualMember = {
  email: string | null;
  /** The membership's own id at Dual (not the account's). */
  id: string;
  inviteStatus: string;
  roleName: string;
  walletId: string | null;
};

export type DualOrganization = {
  createdAt: string | null;
  fqdn: string | null;
  id: string;
  members: DualMember[] | null;
  name: string;
  ownerId: string | null;
};

export function hasAcceptedOwnerMembership(
  organization: DualOrganization,
  walletId: string,
): boolean {
  return organization.members?.some(
    (member) =>
      member.walletId === walletId &&
      member.roleName === "owner" &&
      member.inviteStatus === "accepted",
  ) ?? false;
}

export type DualPermissions = {
  /** organizations.members.create: what inviting a teammate needs. */
  inviteMembers: boolean;
  readActions: boolean;
  readBalance: boolean;
  readObjects: boolean;
  readTemplates: boolean;
  /** organizations.update: what claiming the faucet needs. */
  updateOrganization: boolean;
};

export type DualRole = { name: string; permissions: DualPermissions };

export type FaucetStatus = {
  amount: string;
  eligible: boolean;
  nextClaimAt: number | null;
};

export type FaucetClaim = {
  amount: string;
  balance: string;
  nextClaimAt: number;
};

export type DualActionSummary = {
  affectedObjects: number;
  createdAt: string | null;
  feeBaseUnits: string | null;
  id: string;
  name: string;
  status: string;
};

export type DualObjectSummary = {
  createdAt: string | null;
  description: string | null;
  id: string;
  modifiedAt: string | null;
  name: string | null;
  owner: string | null;
  templateId: string | null;
};

export type DualTemplateSummary = {
  actions: number;
  createdAt: string | null;
  id: string;
  modifiedAt: string | null;
  name: string;
};

function invalid(what: string): WorkspaceError {
  return new WorkspaceError(
    "dual_unavailable",
    `Dual answered with ${what} this app does not recognise. Nothing was changed by this app.`,
    502,
  );
}

function parse<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
  const result = schema.safeParse(json);

  if (!result.success) {
    throw invalid(what);
  }

  return result.data;
}

/** Milliseconds since the epoch, or null for a missing or unreadable time. */
export function parseDualTime(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }

  const at = Date.parse(value);

  return Number.isNaN(at) ? null : at;
}

function toAccount(wallet: z.infer<typeof walletSchema>): DualAccount {
  return {
    activated: wallet.activated,
    address: wallet.account.address,
    disabled: wallet.disabled,
    email: wallet.email ?? null,
    emailVerified: wallet.email_verified,
    id: wallet.id,
  };
}

function toOrganization(
  organization: z.infer<typeof organizationSchema>,
): DualOrganization {
  return {
    createdAt: organization.when_created ?? null,
    fqdn: organization.fqdn ?? null,
    id: organization.id,
    members:
      organization.members?.map((member) => ({
        email: member.email ?? null,
        id: member.id,
        inviteStatus: member.invite_status,
        roleName: member.role_name,
        walletId: member.wallet_id ?? null,
      })) ?? null,
    name: organization.name,
    ownerId: organization.owner_id ?? null,
  };
}

export function parseLogin(json: unknown): {
  account: DualAccount;
  tokens: DualTokens;
} {
  const login = parse(loginSchema, json, "a sign-in");

  return {
    account: toAccount(login.wallet),
    tokens: {
      accessToken: login.access_token,
      refreshToken: login.refresh_token,
    },
  };
}

export function parseRefresh(json: unknown): {
  accessToken: string;
  refreshToken: string | null;
} {
  const refreshed = parse(refreshSchema, json, "a session refresh");

  return {
    accessToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token ?? null,
  };
}

export function parseAccount(json: unknown): DualAccount {
  return toAccount(parse(walletSchema, json, "an account"));
}

export function parseOrganization(json: unknown): DualOrganization {
  return toOrganization(parse(organizationSchema, json, "an organization"));
}

export function parseOrganizationList(json: unknown): {
  next: string | null;
  organizations: DualOrganization[];
} {
  const list = parse(organizationListSchema, json, "an organization list");

  return {
    next: list.next || null,
    organizations: list.organizations.map(toOrganization),
  };
}

export function parseSwitch(json: unknown): {
  accessToken: string;
  organization: DualOrganization;
} {
  const switched = parse(switchSchema, json, "an organization switch");

  return {
    accessToken: switched.access_token,
    organization: toOrganization(switched.organization),
  };
}

export function parseCreated(json: unknown): string {
  return parse(createdSchema, json, "a new organization").id;
}

export function parseCreatedMember(json: unknown): string {
  return parse(createdSchema, json, "a new member").id;
}

/** An accepted invitation's tokens. Anything else in the answer is ignored. */
export function parseInviteAccept(json: unknown): DualTokens {
  const accepted = parse(inviteAcceptSchema, json, "an accepted invitation");

  return {
    accessToken: accepted.access_token,
    refreshToken: accepted.refresh_token,
  };
}

export function parseRole(json: unknown): DualRole {
  const role = parse(roleSchema, json, "a role");
  const can = (resource: string, action: "create" | "read" | "update") =>
    role.permissions.some(
      (permission) =>
        permission.resource === resource && permission.crud[action],
    );

  return {
    name: role.name,
    permissions: {
      inviteMembers: can("organizations.members", "create"),
      readActions: can("ebus.action-logs", "read"),
      readBalance: can("organizations", "read"),
      readObjects: can("objects", "read"),
      readTemplates: can("templates", "read"),
      updateOrganization: can("organizations", "update"),
    },
  };
}

export function parseBalance(json: unknown): string {
  return parse(balanceSchema, json, "a balance").amount;
}

export function parseFaucetStatus(json: unknown): FaucetStatus {
  const status = parse(faucetStatusSchema, json, "a faucet status");

  return {
    amount: status.amount,
    eligible: status.eligible,
    nextClaimAt: parseDualTime(status.next_claim_at),
  };
}

export function parseFaucetClaim(json: unknown): FaucetClaim {
  const claim = parse(faucetClaimSchema, json, "a faucet claim");
  const nextClaimAt = parseDualTime(claim.next_claim_at);

  if (nextClaimAt === null) {
    throw invalid("a faucet claim");
  }

  return { amount: claim.amount, balance: claim.balance, nextClaimAt };
}

export function parseActions(json: unknown): DualActionSummary[] {
  return parse(actionListSchema, json, "an action list").action_logs.map(
    (action) => ({
      affectedObjects: action.affected_objects?.length ?? 0,
      createdAt: action.when_created ?? null,
      feeBaseUnits: action.total_fee_wei ?? null,
      id: action.id,
      name: action.alias || action.name,
      status: action.status,
    }),
  );
}

export function parseObjects(json: unknown): DualObjectSummary[] {
  const list = parse(objectListSchema, json, "an object list");
  const objects =
    list.objects ?? list.items?.map((item) => item.object) ?? null;

  if (objects === null) {
    throw invalid("an object list");
  }

  return objects.map((object) => ({
    createdAt: object.when_created ?? null,
    description: object.metadata?.description ?? null,
    id: object.id,
    modifiedAt: object.when_modified ?? null,
    name: object.metadata?.name ?? null,
    owner: object.owner || null,
    templateId: object.template_id ?? null,
  }));
}

export function parseTemplates(json: unknown): DualTemplateSummary[] {
  return parse(templateListSchema, json, "a template list").templates.map(
    (template) => ({
      actions: template.actions?.length ?? 0,
      createdAt: template.when_created ?? null,
      id: template.id,
      modifiedAt: template.when_modified ?? null,
      name: template.name,
    }),
  );
}

function tokenPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");

  if (parts.length !== 3 || !parts[1]) {
    return null;
  }

  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as unknown;

    return typeof payload === "object" && payload !== null
      ? (payload as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The organization an access token names, when it is a JWT that says; null
 * otherwise. Only used to refuse a token that names another organization:
 * what proves its scope is the organization's own reads, made with it.
 */
export function accessTokenOrganization(token: string): string | null {
  const payload = tokenPayload(token);

  for (const claim of ["organization_id", "org_id", "organizationId"]) {
    const value = payload?.[claim];

    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }

  return null;
}

/**
 * The access token's own expiry, read from its payload when it is a JWT.
 * Only used to decide when to refresh; nothing is trusted from it. Never
 * later than the longest Dual hands out.
 */
export function accessTokenExpiry(
  token: string,
  issuedAt: number,
  limits: { assumedMs: number; maxMs: number },
): number {
  const fallback = issuedAt + limits.assumedMs;
  const exp = tokenPayload(token)?.exp;

  if (typeof exp === "number" && Number.isFinite(exp)) {
    return Math.min(Math.max(exp * 1000, issuedAt), issuedAt + limits.maxMs);
  }

  return fallback;
}
