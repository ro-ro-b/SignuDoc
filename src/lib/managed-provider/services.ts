import { createHash, randomUUID } from "node:crypto";

import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import { requireWorkspaceViewer } from "../dual-workspace/console.ts";
import { WorkspaceError } from "../dual-workspace/protocol.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import type { WorkspaceRole } from "../dual-workspace/store.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  createTenantDraftFromTemplate,
  listTenantTemplates,
  type TenantTemplateListItem,
} from "../dual-tenant/templates.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  DAY_MS,
  firstIssue,
  handoffDisplay,
  handoffTitle,
  mappingInputSchema,
  MAX_PACKAGES,
  MAX_READY_HANDOFFS_PER_CLIENT,
  packageInputSchema,
  prepareInputSchema,
  PROVIDER_SCOPES,
  type Collaborators,
  type HandoffDisplay,
  type HandoffState,
  type PackageApproval,
  type PackageKind,
  type PackageSnapshot,
  type ProviderNetwork,
  type ProviderScope,
  type ReminderPolicy,
  type RelationshipStatus,
  type SigningRole,
} from "./protocol.ts";
import {
  currentNetwork,
  grantParams,
  LIVE_GRANT_SQL,
  notFound,
  providerEventActor,
  readProviderRelationship,
  recordProviderEvent,
  requireLiveGrant,
  requireReady,
  resolveProviderActor,
  transaction,
  UUID,
  isUniqueViolation,
  type ProviderActor,
  type ProviderClientGrant,
  type ProviderEventKind,
  type ReadyProviderActor,
} from "./relations.ts";

// A provider's service packages, and what they do for a client.
//
// A package is the provider's own configuration: a branded name, the
// signing roles its agreement has, whether it needs the client's approval
// route, and a reminder policy for the handoff. A mapping ties it, for one
// client, to one of that client's OWN agreement templates, with a
// fingerprint of the template and of the package's roles at that moment.
//
// Applying a package prepares a handoff: a row in the client's scope naming
// the mapped template, a title and a note. It creates nothing in the
// client's agreements and holds no credential. The client's owner opens it
// in their own workspace and starts the draft through the existing template
// path (createTenantDraftFromTemplate) with their own session, which keeps
// the client's ownership, issuer identity and approval route. Recording on
// Dual, sending, fees and evidence stay behind the agreement's existing
// owner confirmations; a signed quote variation goes on to the client's own
// Dispatch and invoices page for booking.

export type ServicePackage = {
  accent: string | null;
  approval: PackageApproval;
  archivedAt: number | null;
  brandLabel: string;
  createdAt: number;
  description: string | null;
  id: string;
  kind: PackageKind;
  name: string;
  reminder: ReminderPolicy;
  signingRoles: SigningRole[];
  titlePrefix: string;
  updatedAt: number;
  version: number;
};

type PackageRow = {
  accent: string | null;
  approval: PackageApproval;
  archivedAt: number | string | null;
  brandLabel: string;
  createdAt: number | string;
  description: string | null;
  expireAfterDays: number;
  followUpAfterDays: number;
  id: string;
  kind: PackageKind;
  name: string;
  signingPeriodDays: number;
  signingRoles: unknown;
  titlePrefix: string;
  updatedAt: number | string;
  version: number;
};

const PACKAGE_COLUMNS = `p.id, p.kind, p.name, p.description, p.brand_label as "brandLabel",
  p.accent, p.title_prefix as "titlePrefix", p.signing_roles as "signingRoles",
  p.approval, p.follow_up_after_days as "followUpAfterDays",
  p.expire_after_days as "expireAfterDays", p.signing_period_days as "signingPeriodDays",
  p.version, p.archived_at as "archivedAt", p.created_at as "createdAt",
  p.updated_at as "updatedAt"`;

function rolesOf(value: unknown): SigningRole[] {
  return Array.isArray(value)
    ? value.flatMap((role: unknown) =>
        typeof role === "object" &&
        role !== null &&
        typeof (role as { label?: unknown }).label === "string"
          ? [{ label: (role as { label: string }).label }]
          : [],
      )
    : [];
}

function packageFromRow(row: PackageRow): ServicePackage {
  return {
    accent: row.accent,
    approval: row.approval === "required" ? "required" : "none",
    archivedAt: row.archivedAt === null ? null : Number(row.archivedAt),
    brandLabel: row.brandLabel,
    createdAt: Number(row.createdAt),
    description: row.description,
    id: row.id,
    kind: row.kind === "agreement" ? "agreement" : "quote_variation",
    name: row.name,
    reminder: {
      expireAfterDays: Number(row.expireAfterDays),
      followUpAfterDays: Number(row.followUpAfterDays),
      signingPeriodDays: Number(
        row.signingPeriodDays,
      ) as ReminderPolicy["signingPeriodDays"],
    },
    signingRoles: rolesOf(row.signingRoles),
    titlePrefix: row.titlePrefix,
    updatedAt: Number(row.updatedAt),
    version: Number(row.version),
  };
}

export function packageSnapshot(pkg: ServicePackage): PackageSnapshot {
  return {
    accent: pkg.accent,
    approval: pkg.approval,
    brandLabel: pkg.brandLabel,
    kind: pkg.kind,
    name: pkg.name,
    reminder: pkg.reminder,
    signingRoles: pkg.signingRoles,
    titlePrefix: pkg.titlePrefix,
    version: pkg.version,
  };
}

/** What a mapping depends on in the package: how many roles, and approval. */
export function rolesFingerprint(
  pkg: Pick<ServicePackage, "approval" | "signingRoles">,
): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        approval: pkg.approval,
        roleCount: pkg.signingRoles.length,
        schema: "signudoc-managed-package-roles-v1",
      }),
    )
    .digest("hex");
}

/** A fingerprint of the client's template row as stored, or null when it is gone. */
export async function templateFingerprint(
  database: DbExecutor,
  clientWorkspaceId: string,
  templateId: string,
): Promise<string | null> {
  const row = await queryOne<{ fingerprint: string }>(
    database,
    `select encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex') as fingerprint
       from public.dual_tenant_agreement_templates t
      where t.id = $1 and t.workspace_id = $2`,
    [templateId, clientWorkspaceId],
  );

  return row?.fingerprint ?? null;
}

// ---------------------------------------------------------------------------
// A client's templates, as its provider may see them
// ---------------------------------------------------------------------------

export type ClientTemplateView = {
  approvalRequired: boolean;
  id: string;
  name: string;
  roleNames: string[];
  routing: "ordered" | "parallel" | "grouped" | "conditional";
  /** Why a package cannot use it, if it cannot. */
  unusable: string | null;
};

function routingKind(
  routing: TenantTemplateListItem["routing"],
): ClientTemplateView["routing"] {
  if (routing === "ordered" || routing === "parallel") return routing;
  return typeof routing === "string" && routing.startsWith("conditional:")
    ? "conditional"
    : "grouped";
}

/** Names, roles and routing only: never the PDF, fields or who approves. */
function templateView(item: TenantTemplateListItem): ClientTemplateView {
  const routing = routingKind(item.routing);
  let unusable: string | null = null;

  if (item.roleNames.length === 0) {
    unusable = "This template can no longer be used.";
  } else if (item.approvalUnavailable) {
    unusable =
      "This template’s approval needs attention in the client’s workspace.";
  } else if (routing === "conditional") {
    unusable =
      "Templates that route by an amount are not available for handoffs.";
  }

  return {
    approvalRequired: item.approvalRequired,
    id: item.id,
    name: item.name,
    roleNames: item.roleNames,
    routing,
    unusable,
  };
}

export async function listClientTemplates(
  database: DbExecutor,
  actor: ProviderActor,
  relationshipId: string,
): Promise<ClientTemplateView[]> {
  const grant = await requireLiveGrant(
    database,
    actor,
    relationshipId,
    "templates:read",
  );

  return (await listTenantTemplates(database, grant.clientWorkspaceId)).map(
    templateView,
  );
}

/** Why this package cannot use this template, or null when it can. */
export function mappingProblem(
  pkg: Pick<ServicePackage, "approval" | "signingRoles">,
  template: ClientTemplateView,
): string | null {
  if (template.unusable) return template.unusable;

  if (template.roleNames.length !== pkg.signingRoles.length) {
    return `This package has ${plural(pkg.signingRoles.length, "signing role")}; the template has ${plural(template.roleNames.length, "role")}.`;
  }

  if (pkg.approval === "required" && !template.approvalRequired) {
    return "This package needs a template that requires approval before sending.";
  }

  return null;
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

// ---------------------------------------------------------------------------
// Packages
// ---------------------------------------------------------------------------

async function readPackageRow(
  database: DbExecutor,
  actor: ProviderActor,
  packageId: unknown,
  lock = false,
): Promise<ServicePackage> {
  if (typeof packageId !== "string" || !UUID.test(packageId)) {
    throw notFound("package");
  }

  const row = await queryOne<PackageRow>(
    database,
    `select ${PACKAGE_COLUMNS} from public.managed_provider_packages p
      where p.id = $1 and p.provider_workspace_id = $2 and p.network = $3
      ${lock ? "for update" : ""}`,
    [packageId, actor.workspace.id, actor.network],
  );

  if (!row) throw notFound("package");

  return packageFromRow(row);
}

/** One of this provider's packages, or the same 404 for anyone else's. */
export function readPackage(
  database: DbExecutor,
  actor: ProviderActor,
  packageId: unknown,
): Promise<ServicePackage> {
  return readPackageRow(database, actor, packageId);
}

function requireActivePackage(pkg: ServicePackage): void {
  if (pkg.archivedAt !== null) {
    throw new WorkspaceError(
      "invalid_request",
      "This package is archived. Use another, or create it again.",
      409,
    );
  }
}

export type PackageSummary = ServicePackage & {
  mappedClients: number;
  waitingHandoffs: number;
};

export async function listPackages(
  database: DbExecutor,
  actor: ProviderActor,
): Promise<PackageSummary[]> {
  const rows = await queryMany<
    PackageRow & { mappedClients: number; waitingHandoffs: number }
  >(
    database,
    `select ${PACKAGE_COLUMNS},
            (select count(*)::int
               from public.managed_provider_package_mappings m
               join public.managed_provider_relationships r on r.id = m.relationship_id
               join public.dual_workspaces c on c.id = r.client_workspace_id
              where m.package_id = p.id and ${LIVE_GRANT_SQL}) as "mappedClients",
            (select count(*)::int
               from public.managed_provider_handoffs h
               join public.managed_provider_relationships r on r.id = h.relationship_id
               join public.dual_workspaces c on c.id = r.client_workspace_id
              where h.package_id = p.id and h.state = 'ready' and ${LIVE_GRANT_SQL}) as "waitingHandoffs"
       from public.managed_provider_packages p
      where p.provider_workspace_id = $1 and p.network = $2
      order by (p.archived_at is null) desc, p.updated_at desc, p.id
      limit 100`,
    grantParams(actor),
  );

  return rows.map((row) => ({
    ...packageFromRow(row),
    mappedClients: Number(row.mappedClients),
    waitingHandoffs: Number(row.waitingHandoffs),
  }));
}

/** The body's fields, less the route's own `action`. */
function withoutAction(body: Record<string, unknown>): Record<string, unknown> {
  const input = { ...body };

  delete input.action;

  return input;
}

function parsePackage(body: Record<string, unknown>) {
  const input = withoutAction(body);
  const parsed = packageInputSchema.safeParse(input);

  if (!parsed.success) {
    throw new WorkspaceError(
      "invalid_request",
      firstIssue(parsed.error, "Check the package’s details."),
      400,
    );
  }

  return parsed.data;
}

async function ownerActor(
  context: WorkspaceContext,
  token: string | null,
): Promise<ReadyProviderActor> {
  return requireReady(
    await resolveProviderActor(context, token, { owner: true }),
  );
}

function packageEvent(
  actor: ProviderActor,
  kind: ProviderEventKind,
  pkg: Pick<ServicePackage, "id" | "name" | "version">,
  at: number,
  extra: {
    clientWorkspaceId?: string | null;
    detail?: Record<string, unknown>;
    relationshipId?: string | null;
  } = {},
) {
  return {
    actor: providerEventActor(actor),
    at,
    clientWorkspaceId: extra.clientWorkspaceId ?? null,
    detail: { name: pkg.name, version: pkg.version, ...extra.detail },
    kind,
    network: actor.network,
    providerWorkspaceId: actor.workspace.id,
    relationshipId: extra.relationshipId ?? null,
    subjectId: pkg.id,
  };
}

export async function createPackage(
  context: WorkspaceContext,
  token: string | null,
  body: Record<string, unknown>,
): Promise<ServicePackage> {
  const actor = await ownerActor(context, token);
  const input = parsePackage(body);
  const now = context.now();
  const id = randomUUID();

  try {
    return await transaction(context.database, async (tx) => {
      await tx.query(
        `select 1 from public.managed_provider_profiles where workspace_id = $1 for update`,
        [actor.workspace.id],
      );

      const count = await queryOne<{ total: number }>(
        tx,
        `select count(*)::int as total from public.managed_provider_packages
          where provider_workspace_id = $1 and archived_at is null`,
        [actor.workspace.id],
      );

      if ((count?.total ?? 0) >= MAX_PACKAGES) {
        throw new WorkspaceError(
          "rate_limited",
          `You have ${String(MAX_PACKAGES)} packages. Archive one first.`,
          429,
        );
      }

      const row = await queryOne<PackageRow>(
        tx,
        `insert into public.managed_provider_packages as p
           (id, provider_workspace_id, network, kind, name, description,
            brand_label, accent, title_prefix, signing_roles, approval,
            follow_up_after_days, expire_after_days, signing_period_days,
            version, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13,
                 $14, 1, $15, $15)
         returning ${PACKAGE_COLUMNS}`,
        [
          id,
          actor.workspace.id,
          actor.network,
          input.kind,
          input.name,
          input.description,
          input.brandLabel,
          input.accent,
          input.titlePrefix,
          JSON.stringify(input.signingRoles),
          input.approval,
          input.reminder.followUpAfterDays,
          input.reminder.expireAfterDays,
          input.reminder.signingPeriodDays,
          now,
        ],
      );

      if (!row) throw new Error("The package was not stored.");

      const pkg = packageFromRow(row);

      await recordProviderEvent(
        tx,
        packageEvent(actor, "package_created", pkg, now),
      );

      return pkg;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new WorkspaceError(
        "invalid_request",
        "You already have a package with this name.",
        409,
      );
    }

    throw error;
  }
}

export async function updatePackage(
  context: WorkspaceContext,
  token: string | null,
  packageId: unknown,
  body: Record<string, unknown>,
): Promise<ServicePackage> {
  const actor = await ownerActor(context, token);
  const input = parsePackage(body);
  const now = context.now();

  try {
    return await transaction(context.database, async (tx) => {
      const current = await readPackageRow(tx, actor, packageId, true);

      requireActivePackage(current);

      const row = await queryOne<PackageRow>(
        tx,
        `update public.managed_provider_packages as p
            set kind = $3, name = $4, description = $5, brand_label = $6,
                accent = $7, title_prefix = $8, signing_roles = $9::jsonb,
                approval = $10, follow_up_after_days = $11,
                expire_after_days = $12, signing_period_days = $13,
                version = p.version + 1, updated_at = $14
          where p.id = $1 and p.provider_workspace_id = $2 and p.archived_at is null
          returning ${PACKAGE_COLUMNS}`,
        [
          current.id,
          actor.workspace.id,
          input.kind,
          input.name,
          input.description,
          input.brandLabel,
          input.accent,
          input.titlePrefix,
          JSON.stringify(input.signingRoles),
          input.approval,
          input.reminder.followUpAfterDays,
          input.reminder.expireAfterDays,
          input.reminder.signingPeriodDays,
          now,
        ],
      );

      if (!row) throw notFound("package");

      const pkg = packageFromRow(row);
      const remapNeeded = rolesFingerprint(pkg) !== rolesFingerprint(current);

      await recordProviderEvent(
        tx,
        packageEvent(actor, "package_updated", pkg, now, {
          detail: { remapNeeded },
        }),
      );

      return pkg;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new WorkspaceError(
        "invalid_request",
        "You already have a package with this name.",
        409,
      );
    }

    throw error;
  }
}

export async function archivePackage(
  context: WorkspaceContext,
  token: string | null,
  packageId: unknown,
): Promise<void> {
  const actor = await ownerActor(context, token);
  const now = context.now();

  await transaction(context.database, async (tx) => {
    const pkg = await readPackageRow(tx, actor, packageId, true);

    requireActivePackage(pkg);

    await tx.query(
      `update public.managed_provider_packages set archived_at = $2, updated_at = $2
        where id = $1 and archived_at is null`,
      [pkg.id, now],
    );
    await recordProviderEvent(
      tx,
      packageEvent(actor, "package_archived", pkg, now),
    );
  });
}

// ---------------------------------------------------------------------------
// Mappings: one of a client's own templates, for one package
// ---------------------------------------------------------------------------

export type PackageMappingView = {
  clientName: string;
  mappedAt: number;
  relationshipId: string;
  roleNames: string[];
  /** Why it cannot be applied as it is, or null when it can. */
  stale: string | null;
  templateId: string;
  templateName: string;
};

type MappingRow = {
  clientName: string;
  currentFingerprint: string | null;
  mappedAt: number | string;
  relationshipId: string;
  roleNames: unknown;
  rolesFingerprint: string;
  scopes: string[];
  templateFingerprint: string;
  templateId: string;
  templateName: string;
};

function mappingStale(row: MappingRow, pkg: ServicePackage): string | null {
  if (!row.scopes.includes("handoffs:prepare")) {
    return "The client no longer allows prepared drafts.";
  }

  if (row.currentFingerprint === null) {
    return "The client’s template was deleted. Map another one.";
  }

  if (row.currentFingerprint !== row.templateFingerprint) {
    return "The client’s template changed. Map it again.";
  }

  if (row.rolesFingerprint !== rolesFingerprint(pkg)) {
    return "This package’s roles or approval changed. Map it again.";
  }

  return null;
}

/** The package's mappings to clients this actor may still work for. */
export async function listPackageMappings(
  database: DbExecutor,
  actor: ProviderActor,
  pkg: ServicePackage,
  relationshipId?: string,
): Promise<PackageMappingView[]> {
  const rows = await queryMany<MappingRow>(
    database,
    `select m.relationship_id as "relationshipId", m.template_id as "templateId",
            m.template_name as "templateName", m.role_names as "roleNames",
            m.template_fingerprint as "templateFingerprint",
            m.roles_fingerprint as "rolesFingerprint", m.mapped_at as "mappedAt",
            c.organization_name as "clientName", r.scopes,
            (select encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex')
               from public.dual_tenant_agreement_templates t
              where t.id = m.template_id and t.workspace_id = r.client_workspace_id)
              as "currentFingerprint"
       from public.managed_provider_package_mappings m
       join public.managed_provider_relationships r on r.id = m.relationship_id
       join public.dual_workspaces c on c.id = r.client_workspace_id
      where m.package_id = $6 and m.client_workspace_id = r.client_workspace_id
        and ($7::uuid is null or m.relationship_id = $7::uuid)
        and ${LIVE_GRANT_SQL}
      order by c.organization_name, m.relationship_id`,
    [...grantParams(actor), pkg.id, relationshipId ?? null],
  );

  return rows.map((row) => ({
    clientName: row.clientName,
    mappedAt: Number(row.mappedAt),
    relationshipId: row.relationshipId,
    roleNames: Array.isArray(row.roleNames)
      ? row.roleNames.filter((name): name is string => typeof name === "string")
      : [],
    stale: mappingStale(row, pkg),
    templateId: row.templateId,
    templateName: row.templateName,
  }));
}

export async function mapPackage(
  context: WorkspaceContext,
  token: string | null,
  packageId: unknown,
  body: Record<string, unknown>,
): Promise<PackageMappingView> {
  const actor = await ownerActor(context, token);
  const input = withoutAction(body);
  const parsed = mappingInputSchema.safeParse(input);

  if (!parsed.success) {
    throw new WorkspaceError(
      "invalid_request",
      "Choose a client and one of its templates.",
      400,
    );
  }

  const grant = await requireLiveGrant(
    context.database,
    actor,
    parsed.data.relationshipId,
    "templates:read",
  );

  if (!grant.scopes.includes("handoffs:prepare")) {
    throw new WorkspaceError(
      "forbidden",
      `${grant.clientName} has not allowed prepared drafts.`,
      403,
    );
  }

  const now = context.now();

  return transaction(context.database, async (tx) => {
    const pkg = await readPackageRow(tx, actor, packageId, true);

    requireActivePackage(pkg);

    const template = (await listTenantTemplates(tx, grant.clientWorkspaceId))
      .map(templateView)
      .find((candidate) => candidate.id === parsed.data.templateId);

    if (!template) throw notFound("template");

    const problem = mappingProblem(pkg, template);

    if (problem) throw new WorkspaceError("invalid_request", problem, 400);

    const fingerprint = await templateFingerprint(
      tx,
      grant.clientWorkspaceId,
      template.id,
    );

    if (!fingerprint) throw notFound("template");

    await tx.query(
      `insert into public.managed_provider_package_mappings
         (package_id, relationship_id, client_workspace_id, template_id,
          template_name, template_fingerprint, roles_fingerprint, role_names,
          mapped_at, mapped_by_wallet_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
       on conflict (package_id, relationship_id) do update
         set template_id = excluded.template_id,
             template_name = excluded.template_name,
             template_fingerprint = excluded.template_fingerprint,
             roles_fingerprint = excluded.roles_fingerprint,
             role_names = excluded.role_names,
             mapped_at = excluded.mapped_at,
             mapped_by_wallet_id = excluded.mapped_by_wallet_id`,
      [
        pkg.id,
        grant.id,
        grant.clientWorkspaceId,
        template.id,
        template.name,
        fingerprint,
        rolesFingerprint(pkg),
        JSON.stringify(template.roleNames),
        now,
        actor.walletId,
      ],
    );
    await recordProviderEvent(
      tx,
      packageEvent(actor, "package_mapped", pkg, now, {
        clientWorkspaceId: grant.clientWorkspaceId,
        detail: { templateName: template.name },
        relationshipId: grant.id,
      }),
    );

    return {
      clientName: grant.clientName,
      mappedAt: now,
      relationshipId: grant.id,
      roleNames: template.roleNames,
      stale: null,
      templateId: template.id,
      templateName: template.name,
    };
  });
}

export async function unmapPackage(
  context: WorkspaceContext,
  token: string | null,
  packageId: unknown,
  body: Record<string, unknown>,
): Promise<void> {
  const actor = await ownerActor(context, token);
  const relationshipId = body.relationshipId;

  if (typeof relationshipId !== "string" || !UUID.test(relationshipId)) {
    throw notFound("mapping");
  }

  const now = context.now();

  await transaction(context.database, async (tx) => {
    const pkg = await readPackageRow(tx, actor, packageId, true);
    const removed = await queryOne<{
      clientWorkspaceId: string;
      templateName: string;
    }>(
      tx,
      `delete from public.managed_provider_package_mappings m
        using public.managed_provider_relationships r
        where m.package_id = $1 and m.relationship_id = $2
          and r.id = m.relationship_id and r.provider_workspace_id = $3
        returning m.client_workspace_id as "clientWorkspaceId",
                  m.template_name as "templateName"`,
      [pkg.id, relationshipId, actor.workspace.id],
    );

    if (!removed) throw notFound("mapping");

    await recordProviderEvent(
      tx,
      packageEvent(actor, "package_unmapped", pkg, now, {
        clientWorkspaceId: removed.clientWorkspaceId,
        detail: { templateName: removed.templateName },
        relationshipId,
      }),
    );
  });
}

// ---------------------------------------------------------------------------
// Handoffs
// ---------------------------------------------------------------------------

export { handoffDisplay, type HandoffDisplay } from "./protocol.ts";

export type ProviderHandoffView = {
  clientName: string;
  display: HandoffDisplay;
  expiresAt: number;
  followUpAt: number;
  id: string;
  note: string | null;
  packageName: string;
  preparedAt: number;
  preparedByRole: WorkspaceRole;
  reference: string | null;
  relationshipId: string;
  resolvedAt: number | null;
  title: string;
};

type HandoffRow = {
  clientName: string;
  envelopeStatus: string | null;
  expiresAt: number | string;
  followUpAt: number | string;
  id: string;
  note: string | null;
  packageSnapshot: unknown;
  preparedAt: number | string;
  preparedByRole: WorkspaceRole;
  reference: string | null;
  relationshipId: string;
  resolvedAt: number | string | null;
  state: HandoffState;
  title: string;
};

function snapshotName(snapshot: unknown): string {
  return typeof snapshot === "object" &&
    snapshot !== null &&
    typeof (snapshot as { name?: unknown }).name === "string"
    ? (snapshot as { name: string }).name
    : "Service package";
}

/**
 * Handoffs this actor prepared for clients it may still work for, with
 * handoffs:prepare granted. The status of the draft a client started is
 * its status alone: never its id, guests, document or record.
 */
export async function listProviderHandoffs(
  database: DbExecutor,
  actor: ProviderActor,
  now: number,
  filter: { packageId?: string; relationshipId?: string } = {},
): Promise<ProviderHandoffView[]> {
  const rows = await queryMany<HandoffRow>(
    database,
    `select h.id, h.relationship_id as "relationshipId", h.title, h.reference, h.note,
            h.state, h.package_snapshot as "packageSnapshot",
            h.prepared_at as "preparedAt", h.prepared_by_role as "preparedByRole",
            h.follow_up_at as "followUpAt", h.expires_at as "expiresAt",
            h.resolved_at as "resolvedAt", c.organization_name as "clientName",
            e.status as "envelopeStatus"
       from public.managed_provider_handoffs h
       join public.managed_provider_relationships r on r.id = h.relationship_id
       join public.dual_workspaces c on c.id = r.client_workspace_id
       left join public.envelopes e
         on e.id = h.envelope_id and e.workspace_id = h.client_workspace_id
      where h.provider_workspace_id = r.provider_workspace_id
        and h.client_workspace_id = r.client_workspace_id
        and h.network = r.network
        and 'handoffs:prepare' = any(r.scopes)
        and ($6::uuid is null or h.relationship_id = $6::uuid)
        and ($7::uuid is null or h.package_id = $7::uuid)
        and ${LIVE_GRANT_SQL}
      order by h.prepared_at desc, h.id
      limit 100`,
    [
      ...grantParams(actor),
      filter.relationshipId ?? null,
      filter.packageId ?? null,
    ],
  );

  return rows.map((row) => {
    const expiresAt = Number(row.expiresAt);
    const followUpAt = Number(row.followUpAt);

    return {
      clientName: row.clientName,
      display: handoffDisplay(
        {
          envelopeStatus: row.envelopeStatus,
          expiresAt,
          followUpAt,
          state: row.state,
        },
        now,
      ),
      expiresAt,
      followUpAt,
      id: row.id,
      note: row.note,
      packageName: snapshotName(row.packageSnapshot),
      preparedAt: Number(row.preparedAt),
      preparedByRole: row.preparedByRole === "member" ? "member" : "owner",
      reference: row.reference,
      relationshipId: row.relationshipId,
      resolvedAt: row.resolvedAt === null ? null : Number(row.resolvedAt),
      title: row.title,
    };
  });
}

export async function prepareHandoff(
  context: WorkspaceContext,
  token: string | null,
  packageId: unknown,
  body: Record<string, unknown>,
): Promise<{ handoffId: string }> {
  // The owner, or a teammate where the client allowed the provider's team.
  const actor = requireReady(await resolveProviderActor(context, token));
  const input = withoutAction(body);
  const parsed = prepareInputSchema.safeParse(input);

  if (!parsed.success) {
    throw new WorkspaceError(
      "invalid_request",
      firstIssue(parsed.error, "Choose a client and give a reference."),
      400,
    );
  }

  const now = context.now();
  const id = randomUUID();

  return transaction(context.database, async (tx) => {
    const grant = await requireLiveGrant(
      tx,
      actor,
      parsed.data.relationshipId,
      "handoffs:prepare",
    );
    // Serialize handoffs for one client, so the limit below holds.
    await tx.query(
      `select 1 from public.managed_provider_relationships where id = $1 for update`,
      [grant.id],
    );

    const pkg = await readPackageRow(tx, actor, packageId);

    requireActivePackage(pkg);

    const [mapping] = await listPackageMappings(tx, actor, pkg, grant.id);

    if (!mapping) {
      throw new WorkspaceError(
        "invalid_request",
        `Map this package to one of ${grant.clientName}’s templates first.`,
        409,
      );
    }

    if (mapping.stale) {
      throw new WorkspaceError("invalid_request", mapping.stale, 409);
    }

    const fingerprint = await templateFingerprint(
      tx,
      grant.clientWorkspaceId,
      mapping.templateId,
    );

    if (!fingerprint) {
      throw new WorkspaceError(
        "invalid_request",
        "The client’s template was deleted. Map another one.",
        409,
      );
    }

    const waiting = await queryOne<{ total: number }>(
      tx,
      `select count(*)::int as total from public.managed_provider_handoffs
        where relationship_id = $1 and state = 'ready' and expires_at > $2`,
      [grant.id, now],
    );

    if ((waiting?.total ?? 0) >= MAX_READY_HANDOFFS_PER_CLIENT) {
      throw new WorkspaceError(
        "rate_limited",
        `${grant.clientName} already has ${String(MAX_READY_HANDOFFS_PER_CLIENT)} drafts waiting to be started.`,
        429,
      );
    }

    const title = handoffTitle(pkg.titlePrefix, parsed.data.reference);
    const followUpAt = now + pkg.reminder.followUpAfterDays * DAY_MS;
    const expiresAt = now + pkg.reminder.expireAfterDays * DAY_MS;

    await tx.query(
      `insert into public.managed_provider_handoffs
         (id, relationship_id, provider_workspace_id, client_workspace_id, network,
          package_id, package_snapshot, template_id, template_fingerprint, title,
          reference, note, state, prepared_at, prepared_by_wallet_id,
          prepared_by_role, follow_up_at, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, 'ready',
               $13, $14, $15, $16, $17)`,
      [
        id,
        grant.id,
        actor.workspace.id,
        grant.clientWorkspaceId,
        actor.network,
        pkg.id,
        JSON.stringify(packageSnapshot(pkg)),
        mapping.templateId,
        fingerprint,
        title,
        parsed.data.reference,
        parsed.data.note,
        now,
        actor.walletId,
        actor.role,
        followUpAt,
        expiresAt,
      ],
    );
    await recordProviderEvent(tx, {
      actor: providerEventActor(actor),
      at: now,
      clientWorkspaceId: grant.clientWorkspaceId,
      detail: { packageName: pkg.name, title },
      kind: "handoff_prepared",
      network: actor.network,
      providerWorkspaceId: actor.workspace.id,
      relationshipId: grant.id,
      subjectId: id,
    });

    return { handoffId: id };
  });
}

/** The provider withdraws a handoff its client has not started. */
export async function cancelHandoff(
  context: WorkspaceContext,
  token: string | null,
  handoffId: unknown,
): Promise<void> {
  const actor = requireReady(await resolveProviderActor(context, token));

  if (typeof handoffId !== "string" || !UUID.test(handoffId)) {
    throw notFound("handoff");
  }

  const now = context.now();

  await transaction(context.database, async (tx) => {
    const row = await queryOne<{
      relationshipId: string;
      clientWorkspaceId: string;
      title: string;
    }>(
      tx,
      `update public.managed_provider_handoffs h
          set state = 'cancelled', resolved_at = $7, resolved_by_side = 'provider',
              resolved_by_wallet_id = $8
         from public.managed_provider_relationships r, public.dual_workspaces c
        where h.id = $6 and h.state = 'ready'
          and r.id = h.relationship_id and c.id = r.client_workspace_id
          and h.provider_workspace_id = r.provider_workspace_id
          and ${LIVE_GRANT_SQL}
        returning h.relationship_id as "relationshipId",
                  h.client_workspace_id as "clientWorkspaceId", h.title`,
      [...grantParams(actor), handoffId, now, actor.walletId],
    );

    if (!row) throw notFound("handoff waiting to be started");

    await recordProviderEvent(tx, {
      actor: providerEventActor(actor),
      at: now,
      clientWorkspaceId: row.clientWorkspaceId,
      detail: { title: row.title },
      kind: "handoff_cancelled",
      network: actor.network,
      providerWorkspaceId: actor.workspace.id,
      relationshipId: row.relationshipId,
      subjectId: handoffId,
    });
  });
}

// ---------------------------------------------------------------------------
// The client's view: who has access, what they prepared, and what happened
// ---------------------------------------------------------------------------

export type ClientProviderView = {
  approvedAt: number;
  closedAt: number | null;
  closedBySide: "client" | "provider" | null;
  collaborators: Collaborators;
  displayName: string;
  id: string;
  organizationId: string;
  organizationName: string;
  scopes: ProviderScope[];
  status: RelationshipStatus;
  supportContact: string | null;
};

export type ClientHandoffView = {
  display: HandoffDisplay;
  envelopeId: string | null;
  expiresAt: number;
  id: string;
  note: string | null;
  package: PackageSnapshot | null;
  preparedAt: number;
  preparedBy: { email: string | null; role: WorkspaceRole };
  providerName: string;
  reference: string | null;
  relationshipId: string;
  /** The client's own template's roles, in signing order. */
  roleNames: string[];
  templateName: string | null;
  title: string;
};

export type ClientActivityView = {
  actor: {
    email: string | null;
    role: WorkspaceRole;
    side: "client" | "provider";
  };
  at: number;
  detail: Record<string, unknown>;
  id: string;
  kind: ProviderEventKind;
  providerName: string;
};

export type ClientProvidersData = {
  activity: ClientActivityView[];
  canManage: boolean;
  handoffs: ClientHandoffView[];
  network: ProviderNetwork;
  providers: ClientProviderView[];
  readAt: number;
  workspace: { id: string; name: string };
};

function snapshotOf(value: unknown): PackageSnapshot | null {
  if (typeof value !== "object" || value === null) return null;

  const record = value as Partial<PackageSnapshot>;

  return typeof record.name === "string" &&
    typeof record.brandLabel === "string" &&
    Array.isArray(record.signingRoles) &&
    typeof record.reminder === "object" &&
    record.reminder !== null
    ? (record as PackageSnapshot)
    : null;
}

/**
 * The client's own page of service providers, for its owner (who can act)
 * and its teammates (who can look). Everything is constrained to the
 * signed-in workspace and this network in SQL.
 */
export async function readClientProviders(
  context: WorkspaceContext,
  token: string | null,
): Promise<ClientProvidersData> {
  const { role, workspace } = await requireWorkspaceViewer(context, token);
  const network = currentNetwork(context);
  const now = context.now();
  const params = [
    workspace.id,
    network,
    workspace.organizationId,
    workspace.walletId,
  ];

  const [providers, handoffs, activity] = await Promise.all([
    queryMany<{
      approvedAt: number | string;
      closedAt: number | string | null;
      closedBySide: "client" | "provider" | null;
      collaborators: Collaborators;
      displayName: string | null;
      id: string;
      organizationId: string;
      organizationName: string;
      scopes: string[];
      status: RelationshipStatus;
      supportContact: string | null;
    }>(
      context.database,
      `select r.id, r.status, r.scopes, r.collaborators, r.approved_at as "approvedAt",
              r.closed_at as "closedAt", r.closed_by_side as "closedBySide",
              r.provider_organization_id as "organizationId",
              w.organization_name as "organizationName",
              p.display_name as "displayName", p.support_contact as "supportContact"
         from public.managed_provider_relationships r
         join public.dual_workspaces w on w.id = r.provider_workspace_id
         left join public.managed_provider_profiles p
           on p.workspace_id = r.provider_workspace_id and p.network = r.network
        where r.client_workspace_id = $1 and r.network = $2
          and r.client_organization_id = $3 and r.client_owner_wallet_id = $4
        order by (r.status = 'active') desc, r.approved_at desc, r.id
        limit 100`,
      params,
    ),
    queryMany<{
      envelopeId: string | null;
      envelopeStatus: string | null;
      expiresAt: number | string;
      followUpAt: number | string;
      id: string;
      note: string | null;
      packageSnapshot: unknown;
      preparedAt: number | string;
      preparedByEmail: string | null;
      preparedByRole: WorkspaceRole;
      providerName: string;
      reference: string | null;
      relationshipId: string;
      roles: unknown;
      state: HandoffState;
      templateName: string | null;
      title: string;
    }>(
      context.database,
      `select h.id, h.relationship_id as "relationshipId", h.title, h.reference, h.note,
              h.state, h.package_snapshot as "packageSnapshot",
              h.prepared_at as "preparedAt", h.prepared_by_role as "preparedByRole",
              h.follow_up_at as "followUpAt", h.expires_at as "expiresAt",
              coalesce(p.display_name, w.organization_name) as "providerName",
              t.name as "templateName", t.roles,
              e.id as "envelopeId", e.status as "envelopeStatus",
              (select ev.actor_email from public.managed_provider_events ev
                where ev.kind = 'handoff_prepared' and ev.subject_id = h.id::text
                  and ev.client_workspace_id = h.client_workspace_id
                limit 1) as "preparedByEmail"
         from public.managed_provider_handoffs h
         join public.managed_provider_relationships r on r.id = h.relationship_id
         join public.dual_workspaces w on w.id = r.provider_workspace_id
         left join public.managed_provider_profiles p
           on p.workspace_id = r.provider_workspace_id and p.network = r.network
         left join public.dual_tenant_agreement_templates t
           on t.id = h.template_id and t.workspace_id = h.client_workspace_id
         left join public.envelopes e
           on e.id = h.envelope_id and e.workspace_id = h.client_workspace_id
        where h.client_workspace_id = $1 and h.network = $2
          and r.client_workspace_id = $1
          and r.client_organization_id = $3 and r.client_owner_wallet_id = $4
        order by (h.state = 'ready' and h.expires_at > $5) desc, h.prepared_at desc, h.id
        limit 60`,
      [...params, now],
    ),
    queryMany<{
      actorEmail: string | null;
      actorRole: WorkspaceRole;
      actorSide: "client" | "provider";
      at: number | string;
      detail: Record<string, unknown> | null;
      id: string;
      kind: ProviderEventKind;
      providerName: string;
    }>(
      context.database,
      `select e.id::text as id, e.kind, e.actor_side as "actorSide",
              e.actor_role as "actorRole", e.actor_email as "actorEmail",
              e.at, e.detail,
              coalesce(p.display_name, w.organization_name) as "providerName"
         from public.managed_provider_events e
         join public.dual_workspaces w on w.id = e.provider_workspace_id
         left join public.managed_provider_profiles p
           on p.workspace_id = e.provider_workspace_id and p.network = e.network
        where e.client_workspace_id = $1 and e.network = $2
        order by e.at desc, e.id desc
        limit 40`,
      [workspace.id, network],
    ),
  ]);

  return {
    activity: activity.map((event) => ({
      actor: {
        email: event.actorEmail,
        role: event.actorRole === "member" ? "member" : "owner",
        side: event.actorSide,
      },
      at: Number(event.at),
      detail: event.detail ?? {},
      id: event.id,
      kind: event.kind,
      providerName: event.providerName,
    })),
    canManage: role === "owner",
    handoffs: handoffs.map((row) => {
      const expiresAt = Number(row.expiresAt);
      const followUpAt = Number(row.followUpAt);

      return {
        display: handoffDisplay(
          {
            envelopeStatus: row.envelopeStatus,
            expiresAt,
            followUpAt,
            state: row.state,
          },
          now,
        ),
        envelopeId: row.envelopeId,
        expiresAt,
        id: row.id,
        note: row.note,
        package: snapshotOf(row.packageSnapshot),
        preparedAt: Number(row.preparedAt),
        preparedBy: {
          email: row.preparedByEmail,
          role: row.preparedByRole === "member" ? "member" : "owner",
        },
        providerName: row.providerName,
        reference: row.reference,
        relationshipId: row.relationshipId,
        roleNames: Array.isArray(row.roles)
          ? row.roles.flatMap((role: unknown) =>
              typeof role === "object" &&
              role !== null &&
              typeof (role as { name?: unknown }).name === "string"
                ? [(role as { name: string }).name]
                : [],
            )
          : [],
        templateName: row.templateName,
        title: row.title,
      };
    }),
    network,
    providers: providers.map((row) => ({
      approvedAt: Number(row.approvedAt),
      closedAt: row.closedAt === null ? null : Number(row.closedAt),
      closedBySide: row.closedBySide,
      collaborators: row.collaborators === "team" ? "team" : "owner",
      displayName: row.displayName ?? row.organizationName,
      id: row.id,
      organizationId: row.organizationId,
      organizationName: row.organizationName,
      scopes: PROVIDER_SCOPES.filter((scope) => row.scopes.includes(scope)),
      status: row.status,
      supportContact: row.supportContact,
    })),
    readAt: now,
    workspace: { id: workspace.id, name: workspace.organizationName },
  };
}

type ClientHandoffRow = {
  expiresAt: number | string;
  id: string;
  providerWorkspaceId: string;
  relationshipId: string;
  relationshipStatus: RelationshipStatus;
  scopes: string[];
  state: HandoffState;
  templateFingerprint: string;
  templateId: string;
  title: string;
};

async function clientHandoff(
  database: DbExecutor,
  owner: {
    network: ProviderNetwork;
    walletId: string;
    workspace: { id: string; organizationId: string };
  },
  handoffId: unknown,
  lock: boolean,
): Promise<ClientHandoffRow> {
  if (typeof handoffId !== "string" || !UUID.test(handoffId)) {
    throw notFound("prepared draft");
  }

  const row = await queryOne<ClientHandoffRow>(
    database,
    `select h.id, h.relationship_id as "relationshipId", h.title, h.state,
            h.template_id as "templateId", h.template_fingerprint as "templateFingerprint",
            h.expires_at as "expiresAt", h.provider_workspace_id as "providerWorkspaceId",
            r.status as "relationshipStatus", r.scopes
       from public.managed_provider_handoffs h
       join public.managed_provider_relationships r on r.id = h.relationship_id
      where h.id = $1 and h.client_workspace_id = $2 and h.network = $3
        and r.client_workspace_id = $2 and r.network = $3
        and r.client_organization_id = $4 and r.client_owner_wallet_id = $5
      ${lock ? "for update of h" : ""}`,
    [
      handoffId,
      owner.workspace.id,
      owner.network,
      owner.workspace.organizationId,
      owner.walletId,
    ],
  );

  if (!row) throw notFound("prepared draft");

  return row;
}

function requireStartable(row: ClientHandoffRow, now: number): void {
  if (row.state !== "ready") {
    throw new TenantError(
      "conflict",
      row.state === "started"
        ? "This prepared draft has already been started."
        : "This prepared draft is no longer available.",
      409,
    );
  }

  if (
    row.relationshipStatus !== "active" ||
    !row.scopes.includes("handoffs:prepare")
  ) {
    throw new TenantError(
      "conflict",
      "This provider no longer has access to prepare drafts for you.",
      409,
    );
  }

  if (Number(row.expiresAt) <= now) {
    throw new TenantError(
      "conflict",
      "This prepared draft has expired. Ask your provider to prepare it again.",
      409,
    );
  }
}

/**
 * The client's owner starts a prepared draft: an ordinary unsent draft
 * from their OWN template, made in their own signed-in session, exactly as
 * using the template from their Agreement templates page. The handoff is
 * marked started in the same transaction that makes the draft, or neither
 * happens. Nothing reaches Dual and no one is invited.
 */
export async function startHandoff(
  tenant: TenantContext,
  presence: SenderPresence,
  handoffId: unknown,
  body: Record<string, unknown>,
): Promise<{ envelopeId: string; redirectPath: string }> {
  if (body.confirm !== true) {
    throw new TenantError(
      "invalid_request",
      "Confirm that you want to start this draft in your workspace.",
      400,
    );
  }

  const owner = {
    email: presence.session.secrets.email,
    network: currentNetwork(tenant.workspace),
    walletId: presence.workspace.walletId,
    workspace: presence.workspace,
  };
  const now = tenant.now();
  const handoff = await clientHandoff(tenant.database, owner, handoffId, false);

  requireStartable(handoff, now);

  const fingerprint = await templateFingerprint(
    tenant.database,
    owner.workspace.id,
    handoff.templateId,
  );

  if (fingerprint !== handoff.templateFingerprint) {
    throw new TenantError(
      "conflict",
      fingerprint
        ? "Your template changed after this draft was prepared. Ask your provider to prepare it again."
        : "The template this draft was prepared from was deleted.",
      409,
    );
  }

  return createTenantDraftFromTemplate(
    tenant,
    presence,
    handoff.templateId,
    { guests: body.guests, title: handoff.title },
    {
      linkSource: async (tx, envelopeId) => {
        // Checked again under the row's lock, in the draft's own transaction.
        const locked = await clientHandoff(tx, owner, handoff.id, true);

        requireStartable(locked, tenant.now());

        if (
          (await templateFingerprint(
            tx,
            owner.workspace.id,
            locked.templateId,
          )) !== locked.templateFingerprint
        ) {
          throw new TenantError(
            "conflict",
            "Your template changed after this draft was prepared. Ask your provider to prepare it again.",
            409,
          );
        }

        await tx.query(
          `update public.managed_provider_handoffs
              set state = 'started', envelope_id = $2, resolved_at = $3,
                  resolved_by_side = 'client', resolved_by_wallet_id = $4
            where id = $1 and state = 'ready'`,
          [locked.id, envelopeId, tenant.now(), owner.walletId],
        );
        await recordProviderEvent(tx, {
          actor: {
            email: owner.email,
            role: "owner",
            side: "client",
            walletId: owner.walletId,
            workspaceId: owner.workspace.id,
          },
          at: tenant.now(),
          clientWorkspaceId: owner.workspace.id,
          detail: { title: locked.title },
          kind: "handoff_started",
          network: owner.network,
          providerWorkspaceId: locked.providerWorkspaceId,
          relationshipId: locked.relationshipId,
          subjectId: locked.id,
        });
      },
    },
  );
}

/** The client's owner sets a prepared draft aside. */
export async function dismissHandoff(
  context: TenantContext,
  presence: SenderPresence,
  handoffId: unknown,
): Promise<void> {
  const owner = {
    email: presence.session.secrets.email,
    network: currentNetwork(context.workspace),
    walletId: presence.workspace.walletId,
    workspace: presence.workspace,
  };
  const now = context.now();

  await transaction(context.database, async (tx) => {
    const row = await clientHandoff(tx, owner, handoffId, true);

    if (row.state !== "ready") {
      throw new WorkspaceError(
        "invalid_request",
        "This prepared draft is no longer waiting.",
        409,
      );
    }

    await tx.query(
      `update public.managed_provider_handoffs
          set state = 'dismissed', resolved_at = $2, resolved_by_side = 'client',
              resolved_by_wallet_id = $3
        where id = $1 and state = 'ready'`,
      [row.id, now, owner.walletId],
    );
    await recordProviderEvent(tx, {
      actor: {
        email: owner.email,
        role: "owner",
        side: "client",
        walletId: owner.walletId,
        workspaceId: owner.workspace.id,
      },
      at: now,
      clientWorkspaceId: owner.workspace.id,
      detail: { title: row.title },
      kind: "handoff_dismissed",
      network: owner.network,
      providerWorkspaceId: row.providerWorkspaceId,
      relationshipId: row.relationshipId,
      subjectId: row.id,
    });
  });
}

// ---------------------------------------------------------------------------
// The provider's overview
// ---------------------------------------------------------------------------

export type ProviderActivityView = {
  actor: {
    email: string | null;
    role: WorkspaceRole;
    side: "client" | "provider";
  };
  at: number;
  clientName: string | null;
  detail: Record<string, unknown>;
  id: string;
  kind: ProviderEventKind;
};

/**
 * The provider's own activity log, for its owner. A client's owner is shown
 * by role only: the provider has no use for their address.
 */
export async function listProviderActivity(
  database: DbExecutor,
  actor: ProviderActor,
  limit = 20,
): Promise<ProviderActivityView[]> {
  if (actor.role !== "owner") return [];

  const rows = await queryMany<{
    actorEmail: string | null;
    actorRole: WorkspaceRole;
    actorSide: "client" | "provider";
    at: number | string;
    clientName: string | null;
    detail: Record<string, unknown> | null;
    id: string;
    kind: ProviderEventKind;
  }>(
    database,
    `select e.id::text as id, e.kind, e.actor_side as "actorSide",
            e.actor_role as "actorRole",
            case when e.actor_side = 'provider' then e.actor_email end as "actorEmail",
            e.at, e.detail,
            case when e.relationship_id is not null then c.organization_name end as "clientName"
       from public.managed_provider_events e
       left join public.dual_workspaces c on c.id = e.client_workspace_id
      where e.provider_workspace_id = $1 and e.network = $2
      order by e.at desc, e.id desc
      limit $3`,
    [actor.workspace.id, actor.network, limit],
  );

  return rows.map((row) => ({
    actor: {
      email: row.actorEmail,
      role: row.actorRole === "member" ? "member" : "owner",
      side: row.actorSide,
    },
    at: Number(row.at),
    clientName: row.clientName,
    detail: row.detail ?? {},
    id: row.id,
    kind: row.kind,
  }));
}

export type ProviderClientDetail = {
  canMap: boolean;
  canPrepare: boolean;
  grant: ProviderClientGrant;
  handoffs: ProviderHandoffView[];
  mappings: Array<
    PackageMappingView & { packageId: string; packageName: string }
  >;
  packages: ServicePackage[];
  templates: ClientTemplateView[] | null;
};

/** One client's page: its record only while the grant is live. */
export async function readProviderClientDetail(
  database: DbExecutor,
  actor: ProviderActor,
  relationshipId: string,
  now: number,
): Promise<ProviderClientDetail> {
  const grant = await readProviderRelationship(database, actor, relationshipId);

  if (!grant.live) {
    return {
      canMap: false,
      canPrepare: false,
      grant,
      handoffs: [],
      mappings: [],
      packages: [],
      templates: null,
    };
  }

  const canRead = grant.scopes.includes("templates:read");
  const canPrepare = grant.scopes.includes("handoffs:prepare");
  const packages = (await listPackages(database, actor)).filter(
    (pkg) => pkg.archivedAt === null,
  );
  const [templates, handoffs, mappings] = await Promise.all([
    canRead
      ? listClientTemplates(database, actor, grant.id)
      : Promise.resolve(null),
    canPrepare
      ? listProviderHandoffs(database, actor, now, { relationshipId: grant.id })
      : Promise.resolve([]),
    Promise.all(
      packages.map(async (pkg) =>
        (await listPackageMappings(database, actor, pkg, grant.id)).map(
          (mapping) => ({
            ...mapping,
            packageId: pkg.id,
            packageName: pkg.name,
          }),
        ),
      ),
    ).then((lists) => lists.flat()),
  ]);

  return {
    canMap: actor.role === "owner" && canRead && canPrepare,
    canPrepare,
    grant,
    handoffs,
    mappings,
    packages,
    templates,
  };
}
