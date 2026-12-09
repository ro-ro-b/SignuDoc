import { readDocumentPackage, type WorkspaceDocumentPackage } from "./package-proof.ts";
import { randomUUID } from "node:crypto";

import { ZodError } from "zod";

import {
  queryMany,
  queryOne,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "../db/connection.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import { EnvelopeMutationError } from "../envelopes.ts";
import {
  countAnswerableFields,
  findChoiceFieldProblem,
} from "../field-choices.ts";
import {
  fieldPlacementListSchema,
  type FieldPlacement,
} from "../schemas/field.ts";
import {
  saveTemplateSchema,
  templateRolesSchema,
  type TemplateRole,
} from "../schemas/template.ts";
import { buildTemplatePdfKey } from "../services/storage-keys.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  StorageObjectNotFoundError,
  type StorageService,
} from "../services/storage.ts";
import {
  approvalRouteIdentity,
  keptApprovalRouteJson,
  keptApprovalRouteOf,
  TENANT_APPROVAL_ROUTE_MAX_STEPS,
  TENANT_APPROVAL_ROUTE_MIN_STEPS,
  type KeptApprovalRouteStep,
  type TenantApprovalRouteStep,
} from "./agreement.ts";
import {
  approverWalletIdOf,
  requireRosterApprover,
  requireRosterRoute,
} from "./approvers.ts";
import type { SenderPresence } from "./authority.ts";
import {
  conditionalDecision,
  conditionalTemplateRouting,
  conditionalThreshold,
  routingDecisionTableExists,
  routingForDecision,
  type RoutingDecision,
  type TemplateRouting,
} from "./conditional-routing.ts";
import type { TenantContext } from "./context.ts";
import {
  createTenantDraft,
  guestSignatureLabel,
  listTenantParties,
  lockTenantEnvelope,
  validateGuests,
  validateV2Guests,
  type TenantGuestInput,
  type TenantParty,
} from "./draft.ts";
import { tenantAgreementPath } from "./fields.ts";
import {
  isTenantRouting,
  mixedRouting,
  routingGroupsOf,
  isTenantSignerCount,
  TENANT_GUEST_SLOTS,
  TenantError,
  type TenantRecordVersion,
  type TenantRouting,
} from "./protocol.ts";
import { sha256Hex } from "./snapshot.ts";
import {
  requireTenantRoutingColumns,
  tenantRoutingColumnsExist,
} from "./store.ts";
import { defaultTemplateRoleNames } from "./template-roles.ts";

// A workspace's agreement templates (db/migrations/…_dual_tenant_agreement_
// templates.sql, …_dual_tenant_template_record_version.sql): one of its
// agreements kept so it can be started again for new guests. A template
// keeps the PDF as uploaded, in a private copy of its own, one role for each
// of the agreement's guests in signing order, where each role's fields are,
// and the agreement's record version: 1, two roles, as every template saved
// before; or 2, 1 to 10 roles. It keeps no guest, and nothing else of the
// agreement: no value entered, no signature, no audit event, no public
// reference, no record on Dual and no key. The template's name and its role
// labels are the sender's own.
//
// Using one makes an ordinary draft of the template's record version
// (createTenantDraft), one new guest in each role's place, whole or not at
// all. Nothing reaches Dual and no one is invited until the sender presses
// Record on Dual, then Send, on that draft as on any other.
//
// A template also keeps how its guests are invited (routing,
// …_dual_tenant_parallel_routing.sql), chosen when it is saved: ordered, the
// default and every template saved before; or parallel, every guest invited
// at Send to sign in any order, its roles' labels and places deciding only
// whose fields are whose. A parallel template is always record version 2:
// one saved from a two-guest version 1 agreement is a new version 2
// template of two roles, and that agreement is left as it is. A template
// saved before is never read as parallel.
//
// Only the workspace that owns a template lists, uses or deletes it, the
// workspace always being the session's own and never one named by the
// request. Local accounts' templates (src/lib/templates.ts) are another
// table: neither ever reads the other's.

/** A guard on storage, not a product limit anyone should run into. */
export const MAX_TEMPLATES_PER_WORKSPACE = 100;

const UNUSABLE_TEMPLATE_MESSAGE =
  "This template can no longer be used. Delete it, then save the agreement as a template again.";

export type TenantTemplateListItem = {
  documentNames?: string[];
  /**
   * Only for a template that needs approval: the accepted member it names
   * to decide, as Dual listed them when it was saved, or null when the
   * owner decides.
   */
  approvalApprover?: TemplateApproverView | null;
  /**
   * Only for a template whose approval is an ordered route: who decides at
   * each step, in order, as Dual listed members when it was saved
   * (approvalApprover is then null). Absent for every other template.
   */
  approvalRoute?: TemplateApprovalRouteView;
  approvalUnavailable?: true;
  /**
   * Whether each agreement drafted from it needs approval on Dual, once
   * recorded, before it can be sent. False for every template saved before.
   */
  approvalRequired: boolean;
  conditionalThreshold?: number;
  createdAt: number;
  fieldCount: number;
  id: string;
  name: string;
  pageCount: number;
  /** In role order, one per guest a draft from it has; none when its stored roles cannot be used. */
  roleNames: string[];
  /**
   * How a draft from it invites its guests: "ordered" (in role order, each
   * once Dual confirms the signature before theirs) or "parallel" (all at
   * Send, in any order).
   */
  routing: TemplateRouting;
};

type TemplateRow = {
  documentPackage?: WorkspaceDocumentPackage | null;
  /** As stored (false before the column exists). */
  approvalRequired: unknown;
  namedApprovalRequired: boolean;
  createdAt: number;
  fields: unknown;
  id: string;
  name: string;
  pageCount: number;
  /** As stored (tenant_record_version); read through storedRoles. */
  recordVersion: unknown;
  roles: unknown;
  /** As stored ("ordered" before the column exists); read through storedRoles. */
  routing: unknown;
  sourcePdfFilename: string;
  sourcePdfKey: string;
  sourcePdfSizeBytes: number;
  sourceSha256: string;
};

const templateColumns = (routing: boolean, approval: boolean, namedApproval: boolean) => `
  id,
  name,
  source_pdf_key AS "sourcePdfKey",
  source_pdf_filename AS "sourcePdfFilename",
  source_pdf_size_bytes AS "sourcePdfSizeBytes",
  source_sha256 AS "sourceSha256",
  to_jsonb(dual_tenant_agreement_templates) -> 'tenant_document_package' AS "documentPackage",
  page_count AS "pageCount",
  tenant_record_version AS "recordVersion",
  ${routing ? "routing" : "'ordered'::text AS routing"},
  ${approval ? "approval_required" : "false"} AS "approvalRequired",
  ${namedApproval ? "named_approval_required" : "false"} AS "namedApprovalRequired",
  roles,
  fields,
  created_at AS "createdAt"
`;

let approvalSeen = false;

/** Whether templates can need approval yet (…_dual_tenant_template_approval.sql). */
async function approvalColumnExists(database: DbExecutor): Promise<boolean> {
  if (!approvalSeen) {
    const result = await database.query<{ present: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_attribute
         WHERE attrelid = to_regclass('public.dual_tenant_agreement_templates')
           AND attname = 'approval_required'
           AND NOT attisdropped
       ) AS present`,
    );

    approvalSeen = result.rows[0]?.present === true;
  }

  return approvalSeen;
}

async function templateColumnsFor(database: DbExecutor): Promise<string> {
  return templateColumns(
    await tenantRoutingColumnsExist(database),
    await approvalColumnExists(database),
    await approverTableExists(database),
  );
}

/**
 * Whether a save asks for owner approval: false when it says nothing, as
 * every save before; otherwise exactly true or false.
 */
function requestedApproval(input: unknown): boolean {
  const value =
    typeof input === "object" && input !== null && "approvalRequired" in input
      ? (input as { approvalRequired: unknown }).approvalRequired
      : false;

  if (typeof value !== "boolean") {
    throw new TenantError(
      "invalid_request",
      "Choose whether each agreement from this template needs your approval: true or false.",
      400,
    );
  }

  return value;
}

/**
 * The identity and version of an approval template a draft is made from,
 * frozen with the draft and, once recorded, into its manifest. A template
 * naming an approver digests their wallet and membership too (never their
 * email), under a schema of its own; an owner-approval template's digest is
 * exactly what it always was.
 */
function approvalTemplateSha256(
  workspaceId: string,
  template: TemplateRow,
  approver: StoredApprover | null = null,
  /** A route template's steps, in order: digested by wallet and membership, never email. */
  route: readonly TenantApprovalRouteStep[] | null = null,
): string {
  return sha256Hex(
    canonicalJson({
      schema: route
        ? "signudoc-approval-route-template-v1"
        : approver
          ? "signudoc-named-approval-template-v1"
          : "signudoc-approval-template-v1",
      workspaceId,
      id: template.id,
      approvalRequired: true,
      ...(approver
        ? {
            approver: {
              memberId: approver.memberId,
              walletId: approver.walletId,
            },
          }
        : {}),
      ...(route
        ? {
            route: route.map((step) =>
              step.kind === "owner"
                ? { kind: "owner" }
                : { kind: "member", memberId: step.memberId, walletId: step.walletId },
            ),
          }
        : {}),
      createdAt: Number(template.createdAt),
      fields: template.fields,
      pageCount: Number(template.pageCount),
      recordVersion: Number(template.recordVersion),
      roles: template.roles,
      routing: template.routing,
      sourceSha256: template.sourceSha256,
      sourceSizeBytes: Number(template.sourcePdfSizeBytes),
    }),
  );
}

/** What a template shows of the approver it names. */
export type TemplateApproverView = { label: string; walletId: string };
type StoredApprover = { label: string; memberId: string; walletId: string };
/** What a template shows of its approval route: who decides at each step, in order. */
export type TemplateApprovalRouteView = Array<
  { kind: "owner" } | { kind: "member"; label: string; walletId: string }
>;

const approvalRouteView = (
  route: readonly KeptApprovalRouteStep[],
): TemplateApprovalRouteView =>
  route.map((step) =>
    step.kind === "owner"
      ? { kind: "owner" }
      : { kind: "member", label: step.label, walletId: step.walletId },
  );

let routeTableSeen = false;

/** Whether templates can keep an approval route yet (…_dual_tenant_approval_route.sql). */
async function routeTableExists(database: DbExecutor): Promise<boolean> {
  if (!routeTableSeen) {
    const result = await database.query<{ present: boolean }>(
      `SELECT to_regclass('public.dual_tenant_template_approval_routes') IS NOT NULL AS present`,
    );

    routeTableSeen = result.rows[0]?.present === true;
  }

  return routeTableSeen;
}

/**
 * The approval routes a workspace's templates keep, by template id: null
 * for one that cannot be read, which is never read as no route.
 */
async function readTemplateRoutes(
  database: DbExecutor,
  workspaceId: string,
  templateId?: string,
): Promise<Map<string, KeptApprovalRouteStep[] | null>> {
  if (!(await routeTableExists(database))) {
    return new Map();
  }

  const rows = await queryMany<{ route: unknown; templateId: string }>(
    database,
    `SELECT template_id AS "templateId", route
     FROM dual_tenant_template_approval_routes
     WHERE workspace_id = $1 ${templateId ? "AND template_id = $2" : ""}`,
    templateId ? [workspaceId, templateId] : [workspaceId],
  );

  return new Map(rows.map((row) => [row.templateId, keptApprovalRouteOf(row.route)]));
}

type RequestedRouteStep = { kind: "owner" } | { kind: "member"; walletId: string };

/**
 * The approval route a save names: none when it says nothing (or null), as
 * every save before; otherwise 2 to 5 steps in deciding order, each
 * {"kind": "owner"} (the workspace owner, at most once, at any step) or
 * {"kind": "member", "walletId"} (an accepted member, each once). Only with
 * approval required, and never beside a single approver.
 */
function requestedRoute(
  input: unknown,
  approvalRequired: boolean,
  approverWalletId: string | null,
): RequestedRouteStep[] | null {
  const value =
    typeof input === "object" && input !== null && "approvalRoute" in input
      ? (input as { approvalRoute: unknown }).approvalRoute
      : undefined;

  if (value === undefined || value === null) {
    return null;
  }

  if (!approvalRequired) {
    throw new TenantError(
      "invalid_request",
      "Set an approval route only for a template whose agreements need approval.",
      400,
    );
  }

  if (approverWalletId) {
    throw new TenantError(
      "invalid_request",
      "Name either one approver or an approval route, not both.",
      400,
    );
  }

  const invalid = () =>
    new TenantError(
      "invalid_request",
      `An approval route names ${String(TENANT_APPROVAL_ROUTE_MIN_STEPS)} to ${String(TENANT_APPROVAL_ROUTE_MAX_STEPS)} approvers in the order they decide: you at most once, and each member of your organization once.`,
      400,
    );

  if (
    !Array.isArray(value) ||
    value.length < TENANT_APPROVAL_ROUTE_MIN_STEPS ||
    value.length > TENANT_APPROVAL_ROUTE_MAX_STEPS
  ) {
    throw invalid();
  }

  const route = value.map((step: unknown): RequestedRouteStep => {
    if (typeof step === "object" && step !== null && !Array.isArray(step)) {
      const keys = Object.keys(step).sort().join();
      const { kind, walletId } = step as { kind?: unknown; walletId?: unknown };
      const wallet = approverWalletIdOf(walletId);

      if (kind === "owner" && keys === "kind") {
        return { kind: "owner" };
      }

      if (kind === "member" && wallet && keys === "kind,walletId") {
        return { kind: "member", walletId: wallet };
      }
    }

    throw invalid();
  });
  const members = route.filter((step) => step.kind === "member");

  if (
    route.length - members.length > 1 ||
    new Set(members.map((step) => step.walletId)).size !== members.length
  ) {
    throw invalid();
  }

  return route;
}

let approverTableSeen = false;

/** Whether templates can name an approver yet (…_dual_tenant_named_approval.sql). */
async function approverTableExists(database: DbExecutor): Promise<boolean> {
  if (!approverTableSeen) {
    const result = await database.query<{ present: boolean }>(
      `SELECT to_regclass('public.dual_tenant_template_approvers') IS NOT NULL AS present`,
    );

    approverTableSeen = result.rows[0]?.present === true;
  }

  return approverTableSeen;
}

/** The approvers a workspace's templates name, by template id. */
async function readTemplateApprovers(
  database: DbExecutor,
  workspaceId: string,
  templateId?: string,
): Promise<Map<string, StoredApprover>> {
  if (!(await approverTableExists(database))) {
    return new Map();
  }

  const rows = await queryMany<StoredApprover & { templateId: string }>(
    database,
    `SELECT template_id AS "templateId", wallet_id AS "walletId",
            member_id AS "memberId", label
     FROM dual_tenant_template_approvers
     WHERE workspace_id = $1 ${templateId ? "AND template_id = $2" : ""}`,
    templateId ? [workspaceId, templateId] : [workspaceId],
  );

  return new Map(
    rows.map((row) => [
      row.templateId,
      { label: row.label, memberId: row.memberId, walletId: row.walletId },
    ]),
  );
}

/**
 * The approver a save names: none when it says nothing (or null), as every
 * save before; otherwise a Dual wallet id, and only with approval required.
 */
function requestedApprover(input: unknown, approvalRequired: boolean): string | null {
  const value =
    typeof input === "object" && input !== null && "approverWalletId" in input
      ? (input as { approverWalletId: unknown }).approverWalletId
      : undefined;

  if (value === undefined || value === null) {
    return null;
  }

  const walletId = approverWalletIdOf(value);

  if (!walletId) {
    throw new TenantError("invalid_request", "Choose the approver from your organization's members.", 400);
  }

  if (!approvalRequired) {
    throw new TenantError(
      "invalid_request",
      "Name an approver only for a template whose agreements need approval.",
      400,
    );
  }

  return walletId;
}

let tableSeen = false;

async function requireTemplateTable(database: DbExecutor): Promise<void> {
  if (tableSeen) {
    return;
  }

  // The table, with the record version every template is read with.
  const result = await database.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_attribute
       WHERE attrelid = to_regclass('public.dual_tenant_agreement_templates')
         AND attname = 'tenant_record_version'
         AND NOT attisdropped
     ) AS present`,
  );

  tableSeen = result.rows[0]?.present === true;

  if (!tableSeen) {
    throw new TenantError(
      "not_ready",
      "Agreement templates need their database table. Ask your administrator to run npm run db:migrate.",
      503,
    );
  }
}

/** One of the workspace's templates. Another workspace's reads as missing. */
async function readTemplate(
  database: DbExecutor,
  workspaceId: string,
  templateId: string,
  lock = false,
): Promise<TemplateRow | null> {
  if (!/^[0-9a-f-]{36}$/.test(templateId)) {
    return null;
  }

  return queryOne<TemplateRow>(
    database,
    `SELECT ${await templateColumnsFor(database)} FROM dual_tenant_agreement_templates
     WHERE id = $1 AND workspace_id = $2 ${lock ? "FOR SHARE" : ""}`,
    [templateId, workspaceId],
  );
}

async function assertRoomForTemplate(
  database: DbExecutor,
  workspaceId: string,
): Promise<void> {
  const existing = await queryOne<{ total: number }>(
    database,
    `SELECT count(*)::int AS total FROM dual_tenant_agreement_templates WHERE workspace_id = $1`,
    [workspaceId],
  );

  if ((existing?.total ?? 0) >= MAX_TEMPLATES_PER_WORKSPACE) {
    throw new TenantError(
      "conflict",
      `This workspace has ${String(MAX_TEMPLATES_PER_WORKSPACE)} agreement templates, the most it can keep. Delete one to save another.`,
      409,
    );
  }
}

/** The stored PDF, if it is still byte for byte the one on record. */
async function readExactPdf(
  storage: StorageService,
  key: string,
  expected: { sha256: string; sizeBytes: number },
): Promise<Uint8Array | "changed" | "missing"> {
  let body: Uint8Array;

  try {
    body = (await storage.getObject(key)).body;
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) {
      return "missing";
    }

    throw error;
  }

  return body.length === Number(expected.sizeBytes) &&
    sha256Hex(body) === expected.sha256
    ? body
    : "changed";
}

/**
 * A field's label as its template keeps it: as the sender wrote it, except
 * the label a new draft gives each guest's Signature field ("Fern First
 * signs here"), which becomes that guest's role's ("Supplier signs here").
 * Where two guests share a name, the field's own guest's role is the one.
 */
function templateLabel(
  field: Pick<PlacedFieldRow, "label" | "signerId" | "type">,
  guests: readonly TenantParty[],
  roles: readonly TemplateRole[],
): string | undefined {
  if (field.type === "signature") {
    const named = (guest: TenantParty | undefined) =>
      guest !== undefined && field.label === guestSignatureLabel(guest.name);
    const own = guests.findIndex((guest) => guest.id === field.signerId);
    const index = named(guests[own]) ? own : guests.findIndex(named);

    if (index !== -1 && roles[index]) {
      return guestSignatureLabel(roles[index].name);
    }
  }

  return field.label ?? undefined;
}

/**
 * A stored template's record version, roles and routing, or null when they
 * do not fit each other: a version this app does not know, two roles for
 * version 1 or 1 to 10 for version 2 (as the table's own check holds), every
 * role with an id and a label of its own, and a routing this app knows,
 * parallel only for version 2 (as the table's check holds too). Nothing is
 * inferred from the number of roles alone.
 */
function storedRoles(
  row: Pick<TemplateRow, "recordVersion" | "roles" | "routing">,
): {
  recordVersion: TenantRecordVersion;
  roles: TemplateRole[];
  routing: TemplateRouting;
} | null {
  const recordVersion =
    typeof row.recordVersion === "string"
      ? Number(row.recordVersion)
      : row.recordVersion;
  const roles = templateRolesSchema.safeParse(row.roles);
  const routing = row.routing;

  if (!roles.success) {
    return null;
  }

  if (
    recordVersion === 1 &&
    routing === "ordered" &&
    roles.data.length === TENANT_GUEST_SLOTS.length
  ) {
    return { recordVersion: 1, roles: roles.data, routing };
  }

  if (recordVersion === 2 && isTenantSignerCount(roles.data.length)) {
    if (isTenantRouting(routing)) {
      try { routingGroupsOf(routing, roles.data.length); } catch { return null; }
      return { recordVersion: 2, roles: roles.data, routing };
    }
    const threshold = conditionalThreshold(routing);
    if (threshold !== undefined && roles.data.length >= 2) {
      return { recordVersion: 2, roles: roles.data, routing: conditionalTemplateRouting(threshold) };
    }
  }

  return null;
}

/**
 * The routing a save asks for: "ordered" when it names none, as every save
 * before; otherwise exactly "ordered" or "parallel", or a refusal before
 * anything is read or kept.
 */
function requestedRouting(input: unknown): TemplateRouting {
  const value =
    typeof input === "object" && input !== null && "routing" in input
      ? (input as { routing: unknown }).routing
      : undefined;

  if (value === "mixed") return mixedRouting((input as { groups?: unknown }).groups);
  if (value === "conditional")
    return conditionalTemplateRouting((input as { threshold?: unknown }).threshold);

  if (value === undefined) {
    return "ordered";
  }

  if (!isTenantRouting(value)) {
    throw new TenantError(
      "invalid_request",
      "Choose ordered, parallel, signing groups or conditional routing.",
      400,
    );
  }

  return value;
}

/** Labels for roles, each with a new id of its own, checked as a template keeps them. */
function rolesNamed(names: readonly string[]): TemplateRole[] {
  const roles = templateRolesSchema.safeParse(
    names.map((name) => ({ id: randomUUID(), name })),
  );

  if (!roles.success) {
    throw new TenantError(
      "invalid_request",
      roles.error.issues[0]?.message ?? "Give each role a different label.",
      400,
    );
  }

  return roles.data;
}

/** The saves of one workspace's templates take turns on this lock. */
async function lockWorkspaceTemplates(
  tx: DbExecutor,
  workspaceId: string,
): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 17))", [
    workspaceId,
  ]);
}

/**
 * The template a save just wrote, if it was kept: a failed transaction may
 * still have committed, its answer lost. Read under the save's own lock, so
 * a commit still under way has finished first.
 */
async function findSavedTemplate(
  database: DbPool,
  workspaceId: string,
  templateId: string,
): Promise<{ id: string; name: string } | null> {
  return withTransaction(async (tx) => {
    await lockWorkspaceTemplates(tx, workspaceId);

    return queryOne<{ id: string; name: string }>(
      tx,
      `SELECT id, name FROM dual_tenant_agreement_templates WHERE id = $1 AND workspace_id = $2`,
      [templateId, workspaceId],
    );
  }, database);
}

/** Why a layout cannot be started again as is, if anything. */
function layoutProblems(
  roles: readonly TemplateRole[],
  fields: readonly FieldPlacement[],
  pageCount: number,
): string[] {
  const problems: string[] = [];
  const roleIds = new Set(roles.map((role) => role.id));

  if (fields.some((field) => !roleIds.has(field.signerId))) {
    problems.push("every field must belong to one of the signers");
  }

  if (fields.some((field) => field.page > pageCount)) {
    problems.push("every field must be on a page of the document");
  }

  for (const role of roles) {
    if (
      !fields.some(
        (field) => field.signerId === role.id && field.type === "signature",
      )
    ) {
      problems.push(`${role.name} needs a Signature field`);
    }
  }

  // As for recording an agreement: a dropdown short of choices, or a radio
  // button on its own, is not started again.
  const choice = findChoiceFieldProblem(fields);

  if (choice) {
    const whose =
      roles.find((role) => role.id === choice.signerId)?.name ?? "A signer";

    problems.push(
      choice.kind === "dropdown_options"
        ? `${whose}'s dropdown needs at least two choices`
        : `${whose}'s radio button needs another in its group, or to be removed`,
    );
  }

  return problems;
}

type PlacedFieldRow = {
  groupId: string | null;
  height: number;
  label: string | null;
  options: string[] | null;
  page: number;
  required: boolean;
  signerId: string;
  type: FieldPlacement["type"];
  width: number;
  x: number;
  y: number;
};

/**
 * Keeps one of the workspace's agreements, a draft or a signed one, as a
 * template: its PDF as uploaded (checked against the SHA-256 on record, and
 * stored as the template's own copy, read back), its record version, and
 * where its fields are, each guest's as the role in their place. Its
 * guests, what they entered and everything recorded about it stay with the
 * agreement.
 *
 * `routing` ("ordered" unless given) is how a draft from it invites its
 * guests. A parallel template is record version 2, whatever the agreement
 * it is kept from: a two-guest version 1 agreement, its layout checked as
 * for any template, makes one of two roles, and is itself left as it is.
 */
export async function saveTenantTemplate(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  input: unknown,
  options?: { linkSource: (tx: DbExecutor, templateId: string) => Promise<void> },
): Promise<{
  approvalApprover?: TemplateApproverView | null;
  approvalRoute?: TemplateApprovalRouteView;
  id: string;
  name: string;
}> {
  const parsed = saveTemplateSchema.safeParse(input);

  if (!parsed.success) {
    throw new TenantError(
      "invalid_request",
      parsed.error.issues[0]?.path[0] === "name"
        ? "Give the template a name (up to 160 characters)."
        : "Give each role a label of up to 60 characters.",
      400,
    );
  }

  const routing = requestedRouting(input);
  const approvalRequired = requestedApproval(input);
  const approverWalletId = requestedApprover(input, approvalRequired);
  const requestedApprovalRoute = requestedRoute(
    input,
    approvalRequired,
    approverWalletId,
  );
  // Labels given are checked at once; how many there must be is known once
  // the agreement is read.
  const labelled = parsed.data.roleNames
    ? rolesNamed(parsed.data.roleNames)
    : null;
  const { database } = context;
  const workspaceId = presence.workspace.id;

  await requireTemplateTable(database);

  if (routing !== "ordered") {
    await requireTenantRoutingColumns(database);
  }
  if (!isTenantRouting(routing) && !(await routingDecisionTableExists(database))) {
    throw new TenantError("not_ready", "Apply the conditional routing migration before saving this template.", 503);
  }

  if (approvalRequired && !(await approvalColumnExists(database))) {
    throw new TenantError(
      "not_ready",
      "Templates that need approval need their database column. Ask your administrator to run npm run db:migrate.",
      503,
    );
  }

  if (approverWalletId && !(await approverTableExists(database))) {
    throw new TenantError(
      "not_ready",
      "Templates that name an approver need their database table. Ask your administrator to run npm run db:migrate.",
      503,
    );
  }

  if (requestedApprovalRoute && !(await routeTableExists(database))) {
    throw new TenantError(
      "not_ready",
      "Templates with an approval route need their database table. Ask your administrator to run npm run db:migrate.",
      503,
    );
  }

  // Read while holding the agreement, as a field save does, so its record
  // version, its guests and its fields are the ones of one moment.
  const source = await withTransaction(async (tx) => {
    const envelope = await lockTenantEnvelope(tx, workspaceId, envelopeId);

    if (!envelope) {
      return null;
    }

    return {
      envelope,
      walletBacked: (await queryOne<{ present: boolean }>(
        tx,
        `SELECT EXISTS (SELECT 1 FROM signers s WHERE envelope_id=$1
          AND to_jsonb(s)->>'signing_wallet_address' IS NOT NULL) AS present`,
        [envelopeId],
      ))?.present === true,
      fields: await queryMany<PlacedFieldRow>(
        tx,
        `
          SELECT signer_id AS "signerId", type, page, x, y, width, height,
                 required, label, options, group_id AS "groupId"
          FROM fields
          WHERE envelope_id = $1
          ORDER BY page ASC, created_at ASC, id ASC
        `,
        [envelopeId],
      ),
      guests: await listTenantParties(tx, envelopeId),
    };
  }, database);

  if (!source) {
    throw new TenantError("not_found", "No such agreement.", 404);
  }

  const { envelope, guests } = source;
  if (source.walletBacked)
    throw new TenantError("not_ready", "Choose the assigned wallets in a new agreement draft.", 409);
  if (envelope.signatureLevel && envelope.signatureLevel !== "simple") {
    throw new TenantError("not_ready", "Reusable layout templates do not currently preserve the signer certificate policy.", 409);
  }

  if (envelope.status !== "draft" && envelope.status !== "completed") {
    throw new TenantError(
      "conflict",
      "A template is saved from a draft or a signed agreement.",
      409,
    );
  }

  // The template makes drafts of the agreement's own record version, as
  // read under the hold; one this app does not know is not kept.
  const recordVersion = Number(envelope.recordVersion);

  if (recordVersion !== 1 && recordVersion !== 2) {
    throw new TenantError(
      "mismatch",
      "This agreement was made by a version of the app that records it differently, so it cannot be kept as a template.",
      409,
    );
  }

  if (
    (recordVersion === 1
      ? guests.length !== TENANT_GUEST_SLOTS.length
      : !isTenantSignerCount(guests.length)) ||
    guests.some((guest, index) => guest.signOrder !== index + 1)
  ) {
    throw new TenantError(
      "not_ready",
      recordVersion === 1
        ? "Only an agreement with its two guests in signing order can be kept as a template."
        : "Only an agreement with 1 to 10 guests, each in their place in the signing order, can be kept as a template.",
      409,
    );
  }

  // A parallel template makes version 2 drafts, the only ones whose guests
  // are invited together; the agreement it is kept from keeps its own. So
  // does an approval template, whose manifests freeze the approval.
  const templateVersion: TenantRecordVersion =
    routing !== "ordered" || approvalRequired || recordVersion === 2 ? 2 : 1;
  if (isTenantRouting(routing)) routingGroupsOf(routing, guests.length);
  else if (guests.length < 2)
    throw new TenantError("invalid_request", "Conditional routing needs at least two signer roles.", 400);
  const roles =
    labelled ?? rolesNamed(defaultTemplateRoleNames(guests.length));

  if (roles.length !== guests.length) {
    throw new TenantError(
      "invalid_request",
      recordVersion === 1
        ? "Label exactly two roles: the first signer's, then the second's."
        : guests.length === 1
          ? "Label exactly one role: the guest's."
          : `Label exactly ${String(guests.length)} roles, one for each guest, in signing order.`,
      400,
    );
  }

  const roleIdByGuest = new Map(
    guests.map((guest, index) => [guest.id, roles[index]!.id] as const),
  );
  const fields = fieldPlacementListSchema.safeParse(
    source.fields.map((field) => ({
      groupId: field.groupId ?? undefined,
      height: field.height,
      label: templateLabel(field, guests, roles),
      options: field.options ?? undefined,
      page: field.page,
      required: field.required,
      signerId: roleIdByGuest.get(field.signerId) ?? field.signerId,
      type: field.type,
      width: field.width,
      x: field.x,
      y: field.y,
    })),
  );
  const problems = fields.success
    ? layoutProblems(roles, fields.data, Number(envelope.pageCount))
    : ["a field is not one the editor would save"];

  if (!fields.success || problems.length > 0) {
    throw new TenantError(
      "not_ready",
      `This agreement's fields cannot be kept as a template: ${problems.join("; ")}. Fix them with Edit fields, then save it again.`,
      409,
    );
  }

  const storage = context.storage();
  const expected = {
    sha256: envelope.sourcePdfHash,
    sizeBytes: Number(envelope.sourcePdfSizeBytes),
  };
  const original = await readExactPdf(storage, envelope.sourcePdfKey, expected);

  if (original === "missing") {
    throw new TenantError(
      "mismatch",
      "This agreement's original PDF is no longer stored, so it cannot be kept as a template.",
      409,
    );
  }

  if (original === "changed") {
    throw new TenantError(
      "mismatch",
      "The stored PDF is not the original this agreement has on record, so it was not kept as a template.",
      409,
    );
  }

  // Before the PDF is copied, so a full workspace costs no upload. It is
  // counted again when the template is stored.
  await assertRoomForTemplate(database, workspaceId);

  // The member named, as Dual lists them now to the owner's own session:
  // an accepted member with the member role, never the owner, a pending
  // invitation or someone removed.
  const approver = approverWalletId
    ? await requireRosterApprover(context, presence, approverWalletId)
    : null;
  // Likewise every member of a route, from one read of the roster; the
  // owner's step stays the owner's.
  const route = requestedApprovalRoute
    ? await requireRosterRoute(context, presence, requestedApprovalRoute)
    : null;
  const approvalApprover = approvalRequired
    ? {
        approvalApprover: approver
          ? { label: approver.label, walletId: approver.walletId }
          : null,
        ...(route ? { approvalRoute: approvalRouteView(route) } : {}),
      }
    : {};

  const templateId = randomUUID();
  const sourcePdfKey = buildTemplatePdfKey({
    templateId,
    userId: workspaceOwnerRef(workspaceId),
  });
  const now = context.now();

  await storage.putObject({
    body: original,
    contentType: "application/pdf",
    key: sourcePdfKey,
  });

  try {
    // The template's own copy, read back before anything relies on it.
    const copy = await readExactPdf(storage, sourcePdfKey, expected);

    if (!(copy instanceof Uint8Array)) {
      throw new TenantError(
        "mismatch",
        "The template's copy of the PDF did not read back exactly, so nothing was saved. Try again.",
        503,
      );
    }
  } catch (error) {
    // No template was written yet, so nothing can point at the copy.
    await storage.deleteObject(sourcePdfKey).catch(() => undefined);
    throw error;
  }

  try {
    await withTransaction(async (tx) => {
      // Two saves at the same moment would both pass the count above. Here
      // the saves of one workspace take turns.
      await lockWorkspaceTemplates(tx, workspaceId);
      await assertRoomForTemplate(tx, workspaceId);
      // An ordered template leaves its routing to the column's default,
      // exactly as before; only a parallel one names it.
      await tx.query(
        routing !== "ordered"
          ? `
              INSERT INTO dual_tenant_agreement_templates (
                id, workspace_id, name, source_pdf_key, source_pdf_filename,
                source_pdf_size_bytes, source_sha256, page_count, roles, fields,
                tenant_record_version, created_at, updated_at, routing
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $12, $13)
            `
          : `
              INSERT INTO dual_tenant_agreement_templates (
                id, workspace_id, name, source_pdf_key, source_pdf_filename,
                source_pdf_size_bytes, source_sha256, page_count, roles, fields,
                tenant_record_version, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $12)
            `,
        [
          templateId,
          workspaceId,
          parsed.data.name,
          sourcePdfKey,
          envelope.sourcePdfFilename,
          expected.sizeBytes,
          expected.sha256,
          Number(envelope.pageCount),
          JSON.stringify(roles),
          JSON.stringify(fields.data),
          templateVersion,
          now,
          ...(routing !== "ordered" ? [routing] : []),
        ],
      );

      if (envelope.documentPackage) {
        const pack = readDocumentPackage(envelope.documentPackage, envelope.sourcePdfHash, envelope.pageCount);
        await tx.query("UPDATE dual_tenant_agreement_templates SET tenant_document_package=$2 WHERE id=$1", [templateId, pack]);
      }

      // Only a template that needs approval names it, in the same save.
      if (approvalRequired) {
        await tx.query(
          `UPDATE dual_tenant_agreement_templates SET approval_required = true
           WHERE id = $1 AND workspace_id = $2`,
          [templateId, workspaceId],
        );
      }

      // And its approver, beside it, for good.
      if (approver) {
        await tx.query(
          `UPDATE dual_tenant_agreement_templates SET named_approval_required = true
           WHERE id = $1 AND workspace_id = $2`,
          [templateId, workspaceId],
        );
        await tx.query(
          `INSERT INTO dual_tenant_template_approvers (
             template_id, workspace_id, wallet_id, member_id, label, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            templateId,
            workspaceId,
            approver.walletId,
            approver.memberId,
            approver.label,
            now,
          ],
        );
      }

      // Or its route, beside it, for good. The template row says its
      // approval is named, so a lost route, or a release that knows no
      // routes, never reads it as the owner's approval.
      if (route) {
        await tx.query(
          `UPDATE dual_tenant_agreement_templates SET named_approval_required = true
           WHERE id = $1 AND workspace_id = $2`,
          [templateId, workspaceId],
        );
        await tx.query(
          `INSERT INTO dual_tenant_template_approval_routes (
             template_id, workspace_id, route, created_at
           ) VALUES ($1, $2, $3::jsonb, $4)`,
          [templateId, workspaceId, JSON.stringify(keptApprovalRouteJson(route)), now],
        );
      }
      await options?.linkSource(tx, templateId);
    }, database);
  } catch (error) {
    // The transaction may have committed with its answer lost. The copy is
    // removed only once reading shows no template of this id was kept;
    // while that is not known, it stays, so no template loses its PDF.
    let saved: { id: string; name: string } | null;

    try {
      saved = await findSavedTemplate(database, workspaceId, templateId);
    } catch (readError) {
      console.error(
        `Could not tell whether agreement template ${templateId} was saved; its PDF is kept:`,
        readError,
      );

      throw error;
    }

    if (saved) {
      // Its approver was kept in the same transaction, or not at all.
      return { ...saved, ...approvalApprover };
    }

    // Nothing points at the copy, so nothing would ever remove it.
    await storage.deleteObject(sourcePdfKey).catch(() => undefined);
    throw error;
  }

  return { id: templateId, name: parsed.data.name, ...approvalApprover };
}

export async function listTenantTemplates(
  database: DbExecutor,
  workspaceId: string,
): Promise<TenantTemplateListItem[]> {
  await requireTemplateTable(database);

  const rows = await queryMany<TemplateRow>(
    database,
    `SELECT ${await templateColumnsFor(database)} FROM dual_tenant_agreement_templates
     WHERE workspace_id = $1 ORDER BY created_at DESC, id ASC`,
    [workspaceId],
  );
  const approvers = await readTemplateApprovers(database, workspaceId);
  const routes = await readTemplateRoutes(database, workspaceId);

  // The list still opens when one template's stored contents cannot be
  // read: it lists no roles for it, and using it says so.
  return rows.map((row) => {
    const stored = storedRoles(row);
    const threshold = conditionalThreshold(stored?.routing);
    const fields = fieldPlacementListSchema.safeParse(row.fields);
    const approver = approvers.get(row.id);
    // Undefined: no route; null: one that cannot be read.
    const route = routes.get(row.id);

    return {
      ...(row.documentPackage ? { documentNames: row.documentPackage.documents.map(doc => doc.filename) } : {}),
      // Only an approval template says who decides; every other is as before.
      ...(row.approvalRequired === true
        ? {
            approvalApprover: approver
              ? { label: approver.label, walletId: approver.walletId }
              : null,
            ...(route ? { approvalRoute: approvalRouteView(route) } : {}),
          }
        : {}),
      approvalRequired: row.approvalRequired === true,
      ...(threshold !== undefined ? { conditionalThreshold: threshold } : {}),
      // A named approval is exactly one approver or one readable route.
      ...(row.namedApprovalRequired &&
      (route === null || (approver !== undefined) === (route !== undefined))
        ? { approvalUnavailable: true as const }
        : {}),
      createdAt: Number(row.createdAt),
      fieldCount: fields.success
        ? countAnswerableFields(fields.data, () => true)
        : 0,
      id: row.id,
      name: row.name,
      pageCount: Number(row.pageCount),
      roleNames: stored ? stored.roles.map((role) => role.name) : [],
      routing: stored?.routing ?? "ordered",
    };
  });
}

/** The guests a request names, each checked again by createTenantDraft. */
function guestsFrom(value: unknown): TenantGuestInput[] {
  return Array.isArray(value)
    ? value.map((guest: unknown) =>
        typeof guest === "object" && guest !== null
          ? {
              email: (guest as { email?: unknown }).email,
              name: (guest as { name?: unknown }).name,
            }
          : { email: undefined, name: undefined },
      )
    : [];
}

type TemplateDraftInput = { guests: unknown; title: unknown; routingValue?: unknown };

async function templateDraftSource(
  database: DbExecutor,
  workspaceId: string,
  templateId: string,
  input: TemplateDraftInput,
  lock = false,
) {
  await requireTemplateTable(database);

  const template = await readTemplate(database, workspaceId, templateId, lock);

  if (!template) {
    throw new TenantError("not_found", "No such template.", 404);
  }

  const stored = storedRoles(template);
  const fields = fieldPlacementListSchema.safeParse(template.fields);
  const named =
    (
      await readTemplateApprovers(database, workspaceId, template.id)
    ).get(template.id) ?? null;
  // Undefined: no route; null: one that cannot be read, never read as none.
  const keptRoute = (
    await readTemplateRoutes(database, workspaceId, template.id)
  ).get(template.id);

  if (
    !stored ||
    !fields.success ||
    keptRoute === null ||
    (template.approvalRequired === true && stored.recordVersion !== 2) ||
    // A named approval is exactly one approver or one route, never neither.
    template.namedApprovalRequired !== (named !== null || keptRoute !== undefined) ||
    (named !== null && keptRoute !== undefined) ||
    ((named !== null || keptRoute !== undefined) && template.approvalRequired !== true) ||
    layoutProblems(stored.roles, fields.data, Number(template.pageCount))
      .length > 0
  ) {
    throw new TenantError("conflict", UNUSABLE_TEMPLATE_MESSAGE, 409);
  }

  // One guest for each role, checked before the PDF is read or anything is
  // made; createTenantDraft checks them again.
  const { recordVersion, roles } = stored;
  const guests = guestsFrom(input.guests);
  let routing: TenantRouting;
  let decision: RoutingDecision | undefined;
  if (isTenantRouting(stored.routing)) {
    routing = stored.routing;
  } else {
    const threshold = Number(stored.routing.slice("conditional:".length));
    decision = conditionalDecision(template.id, threshold, input.routingValue);
    routing = routingForDecision(decision, roles.length);
  }

  if (recordVersion === 1) {
    validateGuests(guests);
  } else if (guests.length !== roles.length) {
    throw new TenantError(
      "invalid_request",
      roles.length === 1
        ? "This template has one role: name one guest for it."
        : `This template has ${String(roles.length)} roles: name one guest for each, in role order.`,
      400,
    );
  } else {
    validateV2Guests(guests);
  }

  return { template, named, keptRoute, fields: fields.data, roles, guests, routing, decision };
}

function templateDraftSha256(
  workspaceId: string,
  source: Awaited<ReturnType<typeof templateDraftSource>>,
): string {
  const { template, named, keptRoute } = source;
  return sha256Hex(canonicalJson({
    schema: "signudoc-template-draft-source-v1",
    workspaceId,
    template,
    approvalMembership: named && { walletId: named.walletId, memberId: named.memberId },
    approvalRoute: keptRoute ? approvalRouteIdentity(keptRoute) : null,
  }));
}

export async function readTenantTemplateDraftIntent(
  database: DbExecutor,
  workspaceId: string,
  templateId: string,
  input: TemplateDraftInput,
  lock = true,
) {
  const source = await templateDraftSource(database, workspaceId, templateId, input, lock);
  return { name: source.template.name, sha256: templateDraftSha256(workspaceId, source) };
}

/**
 * Starts an ordinary unsent draft with a new guest for each template role,
 * in order. The stored PDF must match its hash; routing, field assignments
 * and approval policy are inherited. Nothing reaches Dual.
 */
export async function createTenantDraftFromTemplate(
  context: TenantContext,
  presence: SenderPresence | { workspace: { id: string } },
  templateId: string,
  input: TemplateDraftInput,
  options?: {
    // Owner-reviewed intake journals its acceptance after preflight, before
    // opening the draft transaction. Only the link belongs to that transaction.
    beforeCreate?: () => Promise<void>;
    linkSource?: (tx: DbExecutor, envelopeId: string) => Promise<void>;
    expectedTemplateSha256?: string;
  },
): Promise<{ envelopeId: string; redirectPath: string }> {
  const workspaceId = presence.workspace.id;
  const source = await templateDraftSource(context.database, workspaceId, templateId, input);
  const { template, named, keptRoute, fields, roles, guests, routing, decision } = source;
  const assertExpectedTemplate = (actual: typeof source) => {
    if (templateDraftSha256(workspaceId, actual) !== options?.expectedTemplateSha256) {
      throw new TenantError("conflict", "The template changed after this draft was requested. Prepare a new request from the current template.", 409);
    }
  };
  if (options?.expectedTemplateSha256) assertExpectedTemplate(source);

  if (routing !== "ordered") {
    await requireTenantRoutingColumns(context.database);
  }

  // The member the template names must still be exactly that accepted
  // member, as Dual lists them now: otherwise nothing is made, and the
  // approval never falls back to the owner or to none.
  if ((named || keptRoute) && !("session" in presence)) {
    throw new TenantError("forbidden", "A named approval route needs the workspace owner.", 403);
  }
  const approver = named && "session" in presence
    ? await requireRosterApprover(
        context,
        presence,
        named.walletId,
        named.memberId,
      )
    : null;
  // Every member of a route likewise, exactly the membership saved: one
  // removed or replaced makes nothing, and no step falls back to anyone.
  const route = keptRoute && "session" in presence ? await requireRosterRoute(context, presence, keptRoute) : null;

  const pdf = await readExactPdf(context.storage(), template.sourcePdfKey, {
    sha256: template.sourceSha256,
    sizeBytes: template.sourcePdfSizeBytes,
  });

  if (!(pdf instanceof Uint8Array)) {
    throw new TenantError(
      "mismatch",
      pdf === "missing"
        ? `This template's PDF is no longer stored. ${UNUSABLE_TEMPLATE_MESSAGE}`
        : `This template's stored PDF is not the one it was saved with. ${UNUSABLE_TEMPLATE_MESSAGE}`,
      409,
    );
  }

  await options?.beforeCreate?.();
  try {
    const { envelopeId } = await createTenantDraft(context, presence, {
      // Inherited by the draft, in its own transaction, for good.
      ...(template.approvalRequired === true
        ? {
            approval: {
              ...(approver && named
                ? {
                    approver: {
                      // The label as Dual lists it now; the identity as saved.
                      label: approver.label,
                      memberId: named.memberId,
                      walletId: named.walletId,
                    },
                  }
                : {}),
              // Labels as Dual lists them now; identities as saved.
              ...(route ? { route } : {}),
              templateId: template.id,
              templateSha256: approvalTemplateSha256(
                presence.workspace.id,
                template,
                named,
                keptRoute ? approvalRouteIdentity(keptRoute) : null,
              ),
            },
          }
        : {}),
      ...(template.documentPackage ? { documentPackage: template.documentPackage } : {}),
      filename: template.sourcePdfFilename,
      guests,
      layout: {
        fields,
        roleIds: roles.map((role) => role.id),
      },
      pdf,
      recordVersion: 2,
      routing,
      routingDecision: decision,
      title: input.title,
    }, options?.expectedTemplateSha256 ? {
      linkSource: async (tx, id) => {
        assertExpectedTemplate(await templateDraftSource(tx, workspaceId, templateId, input, true));
        await options.linkSource?.(tx, id);
      },
    } : options);

    return { envelopeId, redirectPath: tenantAgreementPath(envelopeId) };
  } catch (error) {
    // The editor's checks refused the layout inside the draft's
    // transaction, so nothing was kept.
    if (error instanceof EnvelopeMutationError || error instanceof ZodError) {
      throw new TenantError("conflict", UNUSABLE_TEMPLATE_MESSAGE, 409);
    }

    throw error;
  }
}

/**
 * Deletes one of the workspace's templates and its own copy of the PDF.
 * Drafts made from it keep theirs.
 */
export async function deleteTenantTemplate(
  context: TenantContext,
  presence: SenderPresence,
  templateId: string,
): Promise<void> {
  await requireTemplateTable(context.database);

  const template = await readTemplate(
    context.database,
    presence.workspace.id,
    templateId,
  );

  if (!template) {
    throw new TenantError("not_found", "No such template.", 404);
  }

  // The PDF goes first and the template only once it is gone: if storage
  // fails, the template is still listed and deleting it again tries again.
  // The other way round, a failure would leave a PDF nothing points to.
  try {
    await context.storage().deleteObject(template.sourcePdfKey);
  } catch (error) {
    console.error(
      `Failed to delete the PDF of agreement template ${templateId}:`,
      error,
    );

    throw new TenantError(
      "not_ready",
      "The template's PDF could not be deleted just now, so the template was kept. Try again in a moment.",
      503,
    );
  }

  await context.database.query(
    `DELETE FROM dual_tenant_agreement_templates WHERE id = $1 AND workspace_id = $2`,
    [templateId, presence.workspace.id],
  );
}
