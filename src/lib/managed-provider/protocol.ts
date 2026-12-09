import { z } from "zod";

// Managed service providers: plain data shared by the server and the
// workspace pages. Nothing here reads a request, a session or the database.
//
// A grant's scopes are what a client's owner lets one provider see or do
// for them. Each scope authorizes a separate part of the console:
//
//   templates:read       the names and signing roles of the client's own
//                        agreement templates, to map a service package to one
//   handoffs:prepare     prepared drafts the client's owner reviews and starts
//                        in their own session (nothing is created for them)
//   operations:metadata  operational status
//   billing:usage        completed-job usage and associated public Dual action IDs and fees

export const PROVIDER_SCOPES = [
  "templates:read",
  "handoffs:prepare",
  "operations:metadata",
  "billing:usage",
] as const;

export type ProviderScope = (typeof PROVIDER_SCOPES)[number];

export const DEFAULT_PROVIDER_SCOPES: readonly ProviderScope[] = [
  "templates:read",
  "handoffs:prepare",
  "operations:metadata",
];

export const SCOPE_LABELS: Record<ProviderScope, string> = {
  "billing:usage": "See completed-job usage and fees",
  "handoffs:prepare": "Prepare drafts for you to start",
  "operations:metadata": "See operations status",
  "templates:read": "See template names and roles",
};

export const SCOPE_DETAILS: Record<ProviderScope, string> = {
  "billing:usage":
    "The provider can see completed-job usage and the public Dual action IDs and fees associated with those jobs.",
  "handoffs:prepare":
    "The provider can prepare a draft from one of your own templates. Only your workspace’s owner can start it, record it on Dual and send it.",
  "operations:metadata":
    "The provider can see operational status, such as whether a job is in progress or complete. Fees, evidence, documents, contacts and signatures stay private under this permission.",
  "templates:read":
    "The provider can see the names and signing roles of your agreement templates, to map a service package to one. Never the PDFs.",
};

/**
 * Who on the provider's side may work for a client: its owner alone, or
 * also the provider's teammates Dual confirms on each request.
 */
export const COLLABORATORS = ["owner", "team"] as const;

export type Collaborators = (typeof COLLABORATORS)[number];

export const COLLABORATOR_LABELS: Record<Collaborators, string> = {
  owner: "The provider’s owner only",
  team: "The provider’s owner and team members",
};

export const PACKAGE_KINDS = ["quote_variation", "agreement"] as const;

export type PackageKind = (typeof PACKAGE_KINDS)[number];

export const PACKAGE_KIND_LABELS: Record<PackageKind, string> = {
  agreement: "Agreement",
  quote_variation: "Quote variation",
};

export const PACKAGE_APPROVALS = ["none", "required"] as const;

export type PackageApproval = (typeof PACKAGE_APPROVALS)[number];

/** The signing periods the workspace's Send review offers. */
export const SIGNING_PERIOD_DAYS = [1, 3, 7, 14, 30, 60] as const;

export type ProviderNetwork = "sandbox" | "mainnet";

export type RelationshipStatus = "active" | "revoked" | "ended";

export type InvitationState = "open" | "accepted" | "declined" | "withdrawn";

export type HandoffState = "ready" | "started" | "dismissed" | "cancelled";

/** At most this many open invitations per provider. */
export const MAX_OPEN_INVITATIONS = 20;

/** Invitations last a week. */
export const INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** At most this many packages per provider. */
export const MAX_PACKAGES = 40;

/** At most this many handoffs waiting for one client. */
export const MAX_READY_HANDOFFS_PER_CLIENT = 25;

export const DAY_MS = 24 * 60 * 60 * 1000;

export type SigningRole = { label: string };

export type ReminderPolicy = {
  /** Days after preparing when the provider's console flags a follow-up. */
  followUpAfterDays: number;
  /** Days after preparing when an unstarted handoff can no longer be started. */
  expireAfterDays: number;
  /** The signing period suggested to the client's owner for Send. */
  signingPeriodDays: (typeof SIGNING_PERIOD_DAYS)[number];
};

export type PackageSnapshot = {
  accent: string | null;
  approval: PackageApproval;
  brandLabel: string;
  kind: PackageKind;
  name: string;
  reminder: ReminderPolicy;
  signingRoles: SigningRole[];
  titlePrefix: string;
  version: number;
};

const plain = (max: number, min = 1) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine((value) => !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value), {
      message: "Use plain text on one line.",
    });

const optionalPlain = (max: number) =>
  z
    .string()
    .nullish()
    .transform((value) => (typeof value === "string" ? value.trim() : ""))
    .pipe(
      z
        .string()
        .max(max)
        .refine((value) => !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value), {
          message: "Use plain text.",
        }),
    )
    .transform((value) => (value.length > 0 ? value : null));

export const scopeListSchema = z
  .array(z.enum(PROVIDER_SCOPES))
  .max(PROVIDER_SCOPES.length)
  .transform((scopes) =>
    PROVIDER_SCOPES.filter((scope) => scopes.includes(scope)),
  );

export const profileInputSchema = z.strictObject({
  displayName: plain(80, 2),
  supportContact: optionalPlain(200).refine(
    (value) => value === null || value.length >= 3,
    { message: "Give a support contact of at least 3 characters, or none." },
  ),
});

export const invitationInputSchema = z.strictObject({
  action: z.literal("create"),
  clientLabel: plain(80),
  collaborators: z.enum(COLLABORATORS),
  scopes: scopeListSchema,
});

export const invitationCodeSchema = z.string().trim().min(16).max(64);

export const approveInputSchema = z.strictObject({
  action: z.literal("approve"),
  code: invitationCodeSchema,
  collaborators: z.enum(COLLABORATORS),
  confirm: z.literal(true),
  scopes: scopeListSchema,
});

const reminderSchema = z
  .strictObject({
    expireAfterDays: z.number().int().min(2).max(30),
    followUpAfterDays: z.number().int().min(1).max(14),
    signingPeriodDays: z.literal([...SIGNING_PERIOD_DAYS]),
  })
  .refine((value) => value.expireAfterDays > value.followUpAfterDays, {
    message: "A handoff must expire after its follow-up day.",
    path: ["expireAfterDays"],
  });

export const packageInputSchema = z.strictObject({
  accent: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .nullish()
    .transform((value) => (value ? value.toLowerCase() : null)),
  approval: z.enum(PACKAGE_APPROVALS),
  brandLabel: plain(60, 2),
  description: optionalPlain(280),
  kind: z.enum(PACKAGE_KINDS),
  name: plain(80, 2),
  reminder: reminderSchema,
  signingRoles: z
    .array(z.strictObject({ label: plain(40) }))
    .min(1)
    .max(10),
  titlePrefix: plain(60, 2),
});

export type PackageInput = z.output<typeof packageInputSchema>;

export const mappingInputSchema = z.strictObject({
  relationshipId: z.uuid(),
  templateId: z.string().trim().min(1).max(80),
});

export const prepareInputSchema = z.strictObject({
  note: optionalPlain(500),
  reference: optionalPlain(32).refine(
    (value) =>
      value === null || /^[\p{L}\p{N}][\p{L}\p{N} ._/-]*$/u.test(value),
    { message: "Use letters, numbers, spaces and . _ / - in the reference." },
  ),
  relationshipId: z.uuid(),
});

/** The draft title a handoff gives the client's agreement. */
export function handoffTitle(
  titlePrefix: string,
  reference: string | null,
): string {
  return reference ? `${titlePrefix} · ${reference}` : titlePrefix;
}

/** Narrowing only: a scope list the client already granted, or fewer. */
export function isScopeSubset(
  next: readonly ProviderScope[],
  granted: readonly ProviderScope[],
): boolean {
  return next.every((scope) => granted.includes(scope));
}

/** `team` only where the provider asked for it and the client allows it. */
export function narrowerCollaborators(
  requested: Collaborators,
  chosen: Collaborators,
): Collaborators {
  return requested === "team" && chosen === "team" ? "team" : "owner";
}

export function isProviderScope(value: unknown): value is ProviderScope {
  return (
    typeof value === "string" &&
    (PROVIDER_SCOPES as readonly string[]).includes(value)
  );
}

/** The first problem in a Zod error, said plainly. */
export function firstIssue(error: z.ZodError, fallback: string): string {
  const issue = error.issues[0];

  if (!issue) return fallback;

  const where = issue.path.join(".");

  return where ? `${fallback} (${where}: ${issue.message})` : fallback;
}

/** What a handoff looks like now, to either side. */
export type HandoffDisplay =
  | "waiting"
  | "follow_up"
  | "expired"
  | "draft"
  | "sent"
  | "completed"
  | "declined"
  | "voided"
  | "removed"
  | "dismissed"
  | "cancelled";

export function handoffDisplay(
  handoff: {
    envelopeStatus: string | null;
    expiresAt: number;
    followUpAt: number;
    state: HandoffState;
  },
  now: number,
): HandoffDisplay {
  switch (handoff.state) {
    case "ready":
      if (now >= handoff.expiresAt) return "expired";
      return now >= handoff.followUpAt ? "follow_up" : "waiting";
    case "started":
      switch (handoff.envelopeStatus) {
        case "draft":
        case "sent":
        case "completed":
        case "declined":
        case "voided":
          return handoff.envelopeStatus;
        default:
          return "removed";
      }
    case "dismissed":
      return "dismissed";
    default:
      return "cancelled";
  }
}
