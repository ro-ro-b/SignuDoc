import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { newPublicReceiptName } from "../dual-workspace/public-receipt-name.ts";
import { matchesDemoGuest, SMART_DEMO_ID, SMART_DEMO_POLICY } from "../services/smart-id-demo.ts";
import { CERTIFICATE_ASSURANCE } from "./assurance.ts";
import type { GeneratedAgreementType } from "./agreement-type.ts";
import { signingProviderById } from "../services/signing-providers.ts";
import { readDocumentPackage, type WorkspaceDocumentPackage } from "./package-proof.ts";
import { randomUUID } from "node:crypto";

import {
  queryMany,
  queryOne,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import { replaceHeldDraftFields } from "../envelopes.ts";
import { emailSchema, envelopeTitleSchema, nameSchema } from "../schemas/common.ts";
import type { FieldPlacement } from "../schemas/field.ts";
import { recordAuditEvent } from "../services/audit.ts";
import {
  DocumentImportError,
  importPdfDocument,
} from "../services/document-import.ts";
import { buildEnvelopeOriginalPdfKey } from "../services/storage-keys.ts";
import {
  isApprovalRoute,
  keptApprovalRouteJson,
  TENANT_APPROVAL_POLICY,
  TENANT_MEMBER_APPROVAL_POLICY,
  TENANT_ROUTE_APPROVAL_POLICY,
  type KeptApprovalRouteStep,
} from "./agreement.ts";
import type { SenderPresence } from "./authority.ts";
import { routingForDecision, type RoutingDecision } from "./conditional-routing.ts";
import type { TenantContext } from "./context.ts";
import {
  DUAL_ADDRESS_PATTERN,
  isTenantRouting,
  routingGroupsOf,
  TENANT_GUEST_SLOTS,
  TENANT_V2_MAX_SIGNERS,
  TenantError,
  type TenantRecordVersion,
  type TenantRouting,
} from "./protocol.ts";
import {
  requireTenantRoutingColumns,
  requireTenantTables,
  requireTenantV2Tables,
  tenantRoutingColumnsExist,
} from "./store.ts";

// A workspace's draft: one ordinary PDF, two guests who sign in turn, each
// asked to confirm their email address with a one-time code, and one
// Signature field each. It is an envelope like any other (so the guests
// sign, and the install seals, exactly as for every envelope), owned by the
// workspace and by nothing else.
//
// A draft the composer makes by naming its guests one by one is marked as
// record version 2: 1 to 10 guests in signing order, recorded under
// owner-update-v2 (protocol.ts). So is a draft from an agreement template
// saved from such a draft. Every other draft (the two-guest form, a template
// of record version 1, and every draft made before) is record version 1.
//
// A draft from a template saved as parallel is record version 2 and marked
// parallel too (envelopes.tenant_routing): its guests are all invited at
// Send and sign in any order. Every other draft is ordered, the column's
// default, exactly as before.

/** Where each guest's Signature field goes on the chosen page. */
export const GUEST_FIELD_PLACEMENT = [
  { height: 0.07, width: 0.38, x: 0.08, y: 0.84 },
  { height: 0.07, width: 0.38, x: 0.54, y: 0.84 },
] as const;

/**
 * Record version 2: where guest `index` (from 0) of `count` gets their
 * Signature field on the chosen page. A fixed grid, in signing order: two
 * columns, left then right, row by row, the last row ending where the two
 * fields of a record version 1 draft do (so one or two guests get exactly
 * those places). Ten guests take five rows, between 48% and 91% of the
 * page's height: inside any page, whatever its size.
 */
export function guestSignaturePlacement(
  index: number,
  count: number,
): { height: number; width: number; x: number; y: number } {
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > TENANT_V2_MAX_SIGNERS ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= count
  ) {
    throw new TenantError("invalid_request", "No such guest.", 400);
  }

  const { height, width } = GUEST_FIELD_PLACEMENT[0];
  const gap = 0.02;
  const rows = Math.ceil(count / 2);
  const rowsBelow = rows - 1 - Math.floor(index / 2);
  const y =
    GUEST_FIELD_PLACEMENT[0].y - rowsBelow * (height + gap);

  return {
    height,
    width,
    x: GUEST_FIELD_PLACEMENT[index % 2]!.x,
    y: Math.round(y * 10_000) / 10_000,
  };
}

/** The label each guest's Signature field is given when the draft is made. */
export function guestSignatureLabel(name: string): string {
  return `${name} signs here`;
}

export type TenantGuestInput = { email: unknown; name: unknown; signingWalletAddress?: unknown };

/**
 * An agreement template's fields (src/lib/dual-tenant/templates.ts), each
 * placed for one of its abstract roles, in signing order: one role for each
 * guest, and the guest at each place takes the fields of the role there.
 */
export type TenantDraftLayout = {
  fields: readonly FieldPlacement[];
  roleIds: readonly string[];
};

export type TenantDraftInput = {
  signerAssurance?: unknown;
  documentPackage?: WorkspaceDocumentPackage;
  /**
   * Record version 2 only, from an approval template: the owner approves the
   * issued agreement on Dual before it can be sent. Seeded in the draft's
   * own transaction and never changed (dual_tenant_approvals).
   */
  approval?: {
    /**
     * A named approval: the one accepted member who decides, as the owner
     * chose them and Dual listed them when the draft was made. Absent, the
     * owner decides (owner-v1).
     */
    approver?: { label: string; memberId: string; walletId: string };
    /**
     * An approval route (route-v1): 2 to 5 distinct approvers who decide in
     * this order, members as Dual listed them when the draft was made and
     * the owner at most once. Never with `approver`.
     */
    route?: KeptApprovalRouteStep[];
    templateId: string;
    templateSha256: string;
  };
  filename: string;
  guests: readonly TenantGuestInput[];
  /**
   * Fields to place instead of each guest's Signature field, saved in the
   * draft's own transaction by the editor's checks: the draft is made with
   * all of them or not at all. Its roles must be the guests' places one to
   * one, and its fields theirs only.
   */
  layout?: TenantDraftLayout;
  pdf: Uint8Array;
  /** 1 (the default: exactly two guests) or 2 (1 to 10 guests). */
  recordVersion?: TenantRecordVersion;
  /**
   * "ordered" (the default) or "parallel": every guest invited at Send, in
   * any order. Parallel only for record version 2, from a template saved so.
   */
  routing?: TenantRouting;
  routingDecision?: RoutingDecision;
  /** The page the Signature fields go on; the last page when left out. */
  signaturePage?: unknown;
  title: unknown;
};

type ValidGuest = { email: string; name: string; signingWalletAddress?: string };

/** Form fields of the two-guest form (record version 1). */
const V1_GUEST_FIELDS = [
  "firstName",
  "firstEmail",
  "secondName",
  "secondEmail",
] as const;

/**
 * The guests a new-draft form names, and the record version they make. The
 * composer names each guest with a repeated guestName and guestEmail, in
 * signing order (record version 2, even for two). The two-guest form's
 * firstName, firstEmail, secondName and secondEmail remain accepted for
 * a new two-guest agreement under the current recording policy. The two are never mixed, and the repeated fields
 * must pair up one to one.
 */
export function guestsFromForm(form: FormData): {
  guests: TenantGuestInput[];
  recordVersion: TenantRecordVersion;
} {
  const names = form.getAll("guestName");
  const emails = form.getAll("guestEmail");
  const wallets = form.getAll("guestWallet");

  if (wallets.length && (wallets.length !== names.length || wallets.length !== emails.length)) {
    throw new TenantError("invalid_request", "Give every named guest their own signing wallet address.", 400);
  }

  if (names.length === 0 && emails.length === 0) {
    return {
      guests: [
        { email: form.get("firstEmail"), name: form.get("firstName") },
        { email: form.get("secondEmail"), name: form.get("secondName") },
      ],
      recordVersion: 2,
    };
  }

  if (V1_GUEST_FIELDS.some((field) => form.has(field))) {
    throw new TenantError(
      "invalid_request",
      "Name the guests either one by one (guestName and guestEmail) or as first and second, not both.",
      400,
    );
  }

  if (names.length !== emails.length) {
    throw new TenantError(
      "invalid_request",
      "Give each guest both a name and an email address.",
      400,
    );
  }

  if (names.length > TENANT_V2_MAX_SIGNERS) {
    throw new TenantError(
      "invalid_request",
      `Name between 1 and ${String(TENANT_V2_MAX_SIGNERS)} guests.`,
      400,
    );
  }

  return {
    // A value that is not text (a file) is no name or address at all.
    guests: names.map((name, index) => ({
      email: typeof emails[index] === "string" ? emails[index] : undefined,
      name: typeof name === "string" ? name : undefined,
      ...(wallets.length ? { signingWalletAddress: wallets[index] } : {}),
    })),
    recordVersion: 2,
  };
}

/**
 * Record version 2: 1 to 10 guests in signing order, each with a name and a
 * valid email address, no address twice (compared without regard to case
 * or surrounding space).
 */
export function validateV2Guests(
  guests: readonly TenantGuestInput[],
): ValidGuest[] {
  if (guests.length < 1 || guests.length > TENANT_V2_MAX_SIGNERS) {
    throw new TenantError(
      "invalid_request",
      `Name between 1 and ${String(TENANT_V2_MAX_SIGNERS)} guests, in the order they sign.`,
      400,
    );
  }

  const requiresWallet = guests.some((guest) => guest.signingWalletAddress !== undefined);
  const wallets = new Set<string>();
  const valid = guests.map((guest, index) => {
    const name = nameSchema.safeParse(guest.name);
    const email = emailSchema.safeParse(guest.email);

    if (!name.success || !email.success) {
      throw new TenantError(
        "invalid_request",
        `Give guest ${String(index + 1)}'s name and a valid email address.`,
        400,
      );
    }

    if (!requiresWallet) return { email: email.data, name: name.data };

    const wallet = typeof guest.signingWalletAddress === "string" ? guest.signingWalletAddress.trim() : "";
    if (!DUAL_ADDRESS_PATTERN.test(wallet) || /^0x0{40}$/.test(wallet)) {
      throw new TenantError("invalid_request", `Give guest ${String(index + 1)} a valid, nonzero signing wallet address.`, 400);
    }
    const signingWalletAddress = wallet.toLowerCase();
    if (wallets.has(signingWalletAddress)) {
      throw new TenantError("invalid_request", "Give each guest a different signing wallet address.", 400);
    }
    wallets.add(signingWalletAddress);
    return { email: email.data, name: name.data, signingWalletAddress };
  });
  const addresses = new Set(valid.map((guest) => guest.email.toLowerCase()));

  if (addresses.size !== valid.length) {
    throw new TenantError(
      "invalid_request",
      "Each guest must be a different person, with a different email address.",
      400,
    );
  }

  return valid;
}

export function validateGuests(guests: readonly TenantGuestInput[]): ValidGuest[] {
  if (guests.length !== TENANT_GUEST_SLOTS.length) {
    throw new TenantError(
      "invalid_request",
      "Name exactly two guests: the first signs, then the second.",
      400,
    );
  }

  const valid = guests.map((guest, index) => {
    const name = nameSchema.safeParse(guest.name);
    const email = emailSchema.safeParse(guest.email);

    if (!name.success || !email.success) {
      throw new TenantError(
        "invalid_request",
        `Give the ${TENANT_GUEST_SLOTS[index]} guest's name and a valid email address.`,
        400,
      );
    }

    return { email: email.data, name: name.data };
  });

  if (valid[0]!.email.toLowerCase() === valid[1]!.email.toLowerCase()) {
    throw new TenantError(
      "invalid_request",
      "The two guests must be different people, with different email addresses.",
      400,
    );
  }

  return valid;
}

/**
 * A template's layout fits the guests named for it: exactly one role for
 * each, in signing order, no role twice, and no field for any role but
 * those. Refused before anything is stored.
 */
function assertLayoutFitsGuests(
  layout: TenantDraftLayout,
  guestCount: number,
): void {
  const roleIds = new Set(layout.roleIds);

  if (
    layout.roleIds.length !== guestCount ||
    roleIds.size !== layout.roleIds.length ||
    layout.fields.some((field) => !roleIds.has(field.signerId))
  ) {
    throw new TenantError(
      "invalid_request",
      "The template's roles do not match the guests named for them one to one, so no draft was made.",
      400,
    );
  }
}

/** Creates the workspace's draft. Nothing reaches Dual. */
export async function createTenantDraft(
  context: TenantContext,
  presence: { workspace: { id: string } },
  input: TenantDraftInput,
  options?: {
    agreementType?: GeneratedAgreementType;
    linkSource?: (tx: DbExecutor, envelopeId: string) => Promise<void>;
    linkedSignerWallets?: readonly string[];
    lookupExisting?: (tx: DbExecutor) => Promise<{ envelopeId: string } | null>;
  },
): Promise<{ envelopeId: string }> {
  const title = envelopeTitleSchema.safeParse(input.title);

  if (!title.success) {
    throw new TenantError(
      "invalid_request",
      "Give the agreement a title (up to 160 characters).",
      400,
    );
  }

  const recordVersion = input.recordVersion ?? 2;
  const agreementType = recordVersion === 2 ? options?.agreementType : undefined;
  const routing = input.routing ?? "ordered";
  const walletLinkAllowed = options?.linkedSignerWallets !== undefined &&
    options.linkedSignerWallets.length === input.guests.length &&
    options.linkedSignerWallets.every((address, index) => address === input.guests[index]?.signingWalletAddress);
  if (input.guests.some((guest) => guest.signingWalletAddress !== undefined) &&
      (recordVersion !== 2 || routing !== "ordered" || input.layout || input.approval ||
       input.routingDecision || (options?.linkSource && !walletLinkAllowed) || input.signerAssurance !== undefined)) {
    throw new TenantError("invalid_request", "Participant wallet consent requires a new ordered agreement without a separate certificate policy.", 400);
  }
  const demo = input.signerAssurance === SMART_DEMO_POLICY;
  if (demo && workspaceNetwork(context.transport.bases) === "mainnet") {
    throw new TenantError("invalid_request", "Fictional Smart-ID demo identities are available only in Sandbox.", 400);
  }
  const certificateProvider = demo ? SMART_DEMO_ID : "eideasy";
  if (input.signerAssurance !== undefined && ((!demo && input.signerAssurance !== CERTIFICATE_ASSURANCE) ||
      recordVersion !== 2 || routing !== "ordered" || !signingProviderById(certificateProvider, process.env, presence.workspace.id))) {
    throw new TenantError("not_ready", "The chosen certificate policy requires ordered guests and a configured signing provider.", 409);
  }

  if (
    !isTenantRouting(routing) ||
    (routing !== "ordered" && recordVersion !== 2)
  ) {
    throw new TenantError(
      "invalid_request",
      "Only an agreement of guests named one by one can be signed in any order.",
      400,
    );
  }

  if (input.approval && recordVersion !== 2) {
    throw new TenantError(
      "invalid_request",
      "Only an agreement of guests named one by one can need owner approval.",
      400,
    );
  }

  if (
    input.approval?.route &&
    (input.approval.approver || !isApprovalRoute(input.approval.route))
  ) {
    throw new TenantError(
      "invalid_request",
      "An approval route names 2 to 5 different approvers, the owner at most once, and no single approver besides.",
      400,
    );
  }

  const guests =
    recordVersion === 2
      ? validateV2Guests(input.guests)
      : validateGuests(input.guests);

  if (demo && (guests.length !== 1 || !matchesDemoGuest(guests[0]!.name))) throw new TenantError("invalid_request", "Smart-ID Demo requires one guest named OK TEST.", 400);

  if (input.layout) {
    assertLayoutFitsGuests(input.layout, guests.length);
  }

  if (recordVersion === 2) {
    await requireTenantV2Tables(context.database);
  }

  routingGroupsOf(routing, input.guests.length);
  if (input.routingDecision && routing !== routingForDecision(input.routingDecision, guests.length)) {
    throw new TenantError("mismatch", "The draft does not match its conditional signing plan.", 409);
  }

  if (routing !== "ordered") {
    await requireTenantRoutingColumns(context.database);
  }

  let imported: Awaited<ReturnType<typeof importPdfDocument>>;

  try {
    imported = await importPdfDocument({
      body: input.pdf,
      contentType: "application/pdf",
      filename: input.filename,
    });
  } catch (error) {
    if (error instanceof DocumentImportError) {
      throw new TenantError("invalid_request", error.message, 400);
    }

    throw error;
  }

  const documentPackage = readDocumentPackage(input.documentPackage, imported.sourceHash, imported.pageCount);
  const lastPage = imported.pageCount;
  const page =
    input.signaturePage === undefined ||
    input.signaturePage === null ||
    input.signaturePage === ""
      ? lastPage
      : Number(input.signaturePage);

  if (!Number.isInteger(page) || page < 1 || page > lastPage) {
    throw new TenantError(
      "invalid_request",
      `Choose a page between 1 and ${String(lastPage)} for the signatures.`,
      400,
    );
  }

  const placementOf = (index: number) =>
    recordVersion === 2
      ? guestSignaturePlacement(index, guests.length)
      : GUEST_FIELD_PLACEMENT[index]!;
  const envelopeId = randomUUID();
  const now = Math.floor(context.now() / 1000);
  const sourcePdfKey = buildEnvelopeOriginalPdfKey({
    envelopeId,
    userId: workspaceOwnerRef(presence.workspace.id),
  });
  const storage = context.storage();
  const putSource = () => storage.putObject({
    body: input.pdf,
    contentType: "application/pdf",
    key: sourcePdfKey,
  });
  let sourceAttempted = !options?.lookupExisting;
  if (sourceAttempted) await putSource();

  // A generated draft and its source link commit together. Both the write and
  // its recovery hold this exact envelope lock until their transaction ends.
  const lockGeneratedDraft = (tx: DbExecutor) =>
    tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 29))", [envelopeId]);

  try {
    return await withTransaction(async (tx) => {
      if (documentPackage || options?.linkSource) await lockGeneratedDraft(tx);
      if (options?.lookupExisting) {
        const existing = await options.lookupExisting(tx);
        if (existing) return existing;
        sourceAttempted = true;
        await putSource();
      }
      // Record version 1 leaves the column to its default, exactly as
      // before; only a version 2 draft names it. Likewise only a parallel
      // draft names its routing.
      await tx.query(
        routing !== "ordered"
          ? `
              INSERT INTO envelopes (
                id, user_id, workspace_id, title, status, source_pdf_key,
                source_pdf_filename, source_pdf_size_bytes, page_count,
                source_pdf_hash, created_at, updated_at, tenant_record_version,
                tenant_routing
              ) VALUES ($1, NULL, $2, $3, 'draft', $4, $5, $6, $7, $8, $9, $9, 2, $10)
            `
          : recordVersion === 2
            ? `
              INSERT INTO envelopes (
                id, user_id, workspace_id, title, status, source_pdf_key,
                source_pdf_filename, source_pdf_size_bytes, page_count,
                source_pdf_hash, created_at, updated_at, tenant_record_version
              ) VALUES ($1, NULL, $2, $3, 'draft', $4, $5, $6, $7, $8, $9, $9, 2)
            `
            : `
              INSERT INTO envelopes (
                id, user_id, workspace_id, title, status, source_pdf_key,
                source_pdf_filename, source_pdf_size_bytes, page_count,
                source_pdf_hash, created_at, updated_at
              ) VALUES ($1, NULL, $2, $3, 'draft', $4, $5, $6, $7, $8, $9, $9)
            `,
        [
          envelopeId,
          presence.workspace.id,
          title.data,
          sourcePdfKey,
          imported.filename,
          imported.sizeBytes,
          imported.pageCount,
          imported.sourceHash,
          now,
          ...(routing !== "ordered" ? [routing] : []),
        ],
      );

      if (input.signerAssurance) {
        await tx.query("UPDATE envelopes SET signature_level='advanced', signature_provider=$2 WHERE id=$1", [envelopeId, certificateProvider]);
      }
      if (documentPackage) {
        await tx.query("UPDATE envelopes SET tenant_document_package=$2 WHERE id=$1", [envelopeId, documentPackage]);
      }
      if (input.routingDecision) {
        const { template_id, threshold, value } = input.routingDecision;
        await tx.query(
          `INSERT INTO dual_tenant_routing_decisions (envelope_id, template_id, threshold, value)
           VALUES ($1, $2, $3, $4)`,
          [envelopeId, template_id, threshold, value],
        );
      }

      // With the draft or not at all, and never changed after.
      if (input.approval?.route) {
        const { route } = input.approval;
        // Milliseconds, as for every approval row (the envelope's are seconds).
        const madeAt = context.now();

        // The draft's own row never decides: each step does, in order. The
        // database checks the route is its template's, step for step, and
        // complete at commit.
        await tx.query(
          `
            INSERT INTO dual_tenant_approvals (
              envelope_id, workspace_id, policy, template_id, template_sha256,
              native_template_name, created_at, updated_at, approval_route
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8::jsonb)
          `,
          [
            envelopeId,
            presence.workspace.id,
            TENANT_ROUTE_APPROVAL_POLICY,
            input.approval.templateId,
            input.approval.templateSha256,
            newPublicReceiptName(),
            madeAt,
            JSON.stringify(keptApprovalRouteJson(route)),
          ],
        );

        for (const [index, step] of route.entries()) {
          await tx.query(
            `
              INSERT INTO dual_tenant_approval_steps (
                envelope_id, step, kind, approver_wallet_id, approver_member_id,
                approver_label, native_template_name, created_at, updated_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
            `,
            [
              envelopeId,
              index + 1,
              step.kind,
              step.kind === "member" ? step.walletId : null,
              step.kind === "member" ? step.memberId : null,
              step.kind === "member" ? step.label : null,
              // Each step's decision on its own one-supply template (approval.ts).
              newPublicReceiptName(),
              madeAt,
            ],
          );
        }
      } else if (input.approval) {
        const { approver } = input.approval;
        const values = [
          envelopeId,
          presence.workspace.id,
          approver ? TENANT_MEMBER_APPROVAL_POLICY : TENANT_APPROVAL_POLICY,
          input.approval.templateId,
          input.approval.templateSha256,
          // The decision's own one-supply template on Dual (approval.ts).
          newPublicReceiptName(),
          context.now(),
        ];

        // An owner approval inserts exactly the columns it always did.
        await tx.query(
          approver
            ? `
                INSERT INTO dual_tenant_approvals (
                  envelope_id, workspace_id, policy, template_id, template_sha256,
                  native_template_name, created_at, updated_at,
                  approver_wallet_id, approver_member_id, approver_label
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10)
              `
            : `
                INSERT INTO dual_tenant_approvals (
                  envelope_id, workspace_id, policy, template_id, template_sha256,
                  native_template_name, created_at, updated_at
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
              `,
          approver
            ? [...values, approver.walletId, approver.memberId, approver.label]
            : values,
        );
      }

      for (const pageInfo of imported.pages) {
        await tx.query(
          `
            INSERT INTO envelope_pages (id, envelope_id, page_number, width_pt, height_pt)
            VALUES ($1, $2, $3, $4, $5)
          `,
          [
            randomUUID(),
            envelopeId,
            pageInfo.pageNumber,
            pageInfo.widthPt,
            pageInfo.heightPt,
          ],
        );
      }

      const signerIds: string[] = [];

      for (const [index, guest] of guests.entries()) {
        const signerId = randomUUID();
        const placement = placementOf(index);

        signerIds.push(signerId);
        await tx.query(
          `
            INSERT INTO signers (
              id, envelope_id, name, email, sign_order, status, role,
              require_email_code, created_at, updated_at${guest.signingWalletAddress ? ", signing_wallet_address" : ""}
            ) VALUES ($1, $2, $3, $4, $5, 'pending', 'signer', true, $6, $6${guest.signingWalletAddress ? ", $7" : ""})
          `,
          [signerId, envelopeId, guest.name, guest.email, index + 1, now,
            ...(guest.signingWalletAddress ? [guest.signingWalletAddress] : [])],
        );

        if (input.layout) {
          continue;
        }

        await tx.query(
          `
            INSERT INTO fields (
              id, envelope_id, signer_id, type, page, x, y, width, height,
              required, label, created_at, updated_at
            ) VALUES ($1, $2, $3, 'signature', $4, $5, $6, $7, $8, true, $9, $10, $10)
          `,
          [
            randomUUID(),
            envelopeId,
            signerId,
            page,
            placement.x,
            placement.y,
            placement.width,
            placement.height,
            guestSignatureLabel(guest.name),
            now + index,
          ],
        );
      }

      if (input.layout) {
        const signerIdByRole = new Map(
          input.layout.roleIds.map(
            (roleId, index) => [roleId, signerIds[index]] as const,
          ),
        );

        // Only where each field is and what it asks, never an id or a value.
        // Every field's role is one of the guests' (checked above); were it
        // not, it would keep its role id, which is no signer of this draft,
        // so the editor's checks would refuse it and nothing would be kept.
        await replaceHeldDraftFields(
          tx,
          envelopeId,
          input.layout.fields.map((field) => ({
            groupId: field.groupId,
            height: field.height,
            label: field.label,
            options: field.options,
            page: field.page,
            required: field.required,
            signerId: signerIdByRole.get(field.signerId) ?? field.signerId,
            type: field.type,
            width: field.width,
            x: field.x,
            y: field.y,
          })),
          now,
        );
      }

      await recordAuditEvent(
        {
          actorEmail: null,
          actorType: "sender",
          createdAt: now,
          envelopeId,
          event: "created",
          metadata: agreementType ? { agreementType } : null,
        },
        tx,
      );
      await options?.linkSource?.(tx, envelopeId);
      return { envelopeId };
    }, context.database);
  } catch (error) {
    if (!sourceAttempted) throw error;
    if (documentPackage || options?.linkSource) {
      // A lost COMMIT acknowledgement can arrive after Postgres kept the
      // envelope. Only a successful read establishing absence permits cleanup.
      const saved = await withTransaction(async (tx) => {
        await lockGeneratedDraft(tx);
        return queryOne<{
          workspace_id: string | null; source_pdf_key: string;
          source_pdf_hash: string; source_pdf_size_bytes: number;
        }>(tx, `SELECT workspace_id, source_pdf_key, source_pdf_hash, source_pdf_size_bytes
                FROM envelopes WHERE id=$1`, [envelopeId]);
      }, context.database);
      if (saved) {
        if (saved.workspace_id !== presence.workspace.id || saved.source_pdf_key !== sourcePdfKey ||
            saved.source_pdf_hash !== imported.sourceHash || Number(saved.source_pdf_size_bytes) !== imported.sizeBytes) {
          throw new TenantError("mismatch", "The generated draft could not be reconciled with its exact stored source.", 409);
        }
        return { envelopeId };
      }
    }
    await storage.deleteObject(sourcePdfKey).catch(() => undefined);
    throw error;
  }

}

export type TenantEnvelopeRow = {
  signatureLevel?: string;
  signatureProvider?: string | null;
  documentPackage?: WorkspaceDocumentPackage | null;
  completedAt: number | null;
  createdAt: number;
  expiresAt: number | null;
  id: string;
  pageCount: number;
  /** As stored (envelopes.tenant_record_version); read through draftRecordVersionOf. */
  recordVersion: number;
  sentAt: number | null;
  signedPdfKey: string | null;
  signedPdfSha256: string | null;
  sourcePdfFilename: string;
  sourcePdfHash: string;
  sourcePdfKey: string;
  sourcePdfSizeBytes: number;
  status: "completed" | "declined" | "draft" | "sent" | "voided";
  title: string;
  updatedAt: number;
};

const ENVELOPE_COLUMNS = `
  id,
  title,
  status,
  source_pdf_key AS "sourcePdfKey",
  source_pdf_filename AS "sourcePdfFilename",
  source_pdf_size_bytes AS "sourcePdfSizeBytes",
  source_pdf_hash AS "sourcePdfHash",
  to_jsonb(envelopes) -> 'tenant_document_package' AS "documentPackage",
  page_count AS "pageCount",
  signed_pdf_key AS "signedPdfKey",
  signed_pdf_sha256 AS "signedPdfSha256",
  sent_at AS "sentAt",
  completed_at AS "completedAt",
  expires_at AS "expiresAt",
  tenant_record_version AS "recordVersion",
  signature_level AS "signatureLevel",
  signature_provider AS "signatureProvider",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

/** One of the workspace's envelopes. Another workspace's reads as missing. */
export async function readTenantEnvelope(
  database: DbExecutor,
  workspaceId: string,
  envelopeId: string,
): Promise<TenantEnvelopeRow | null> {
  if (!/^[0-9a-f-]{36}$/.test(envelopeId)) {
    return null;
  }

  return queryOne<TenantEnvelopeRow>(
    database,
    `SELECT ${ENVELOPE_COLUMNS} FROM envelopes WHERE id = $1 AND workspace_id = $2`,
    [envelopeId, workspaceId],
  );
}

/**
 * Takes hold of one of the workspace's envelopes inside `tx`, or null when
 * the workspace has no such envelope. Saving its fields and freezing it on
 * "Record on Dual" both take this row first, so one waits for the other:
 * what is frozen is the layout as saved, and no save lands afterwards. Each
 * checks the status and the frozen record only once it holds the row.
 *
 * The lock an UPDATE takes, not FOR UPDATE: the rows written next need a
 * share of this row for their foreign keys.
 */
export async function lockTenantEnvelope(
  tx: DbExecutor,
  workspaceId: string,
  envelopeId: string,
): Promise<TenantEnvelopeRow | null> {
  if (!/^[0-9a-f-]{36}$/.test(envelopeId)) {
    return null;
  }

  return queryOne<TenantEnvelopeRow>(
    tx,
    `SELECT ${ENVELOPE_COLUMNS} FROM envelopes
     WHERE id = $1 AND workspace_id = $2
     FOR NO KEY UPDATE`,
    [envelopeId, workspaceId],
  );
}

export async function requireTenantEnvelope(
  database: DbExecutor,
  workspaceId: string,
  envelopeId: string,
): Promise<TenantEnvelopeRow> {
  const envelope = await readTenantEnvelope(database, workspaceId, envelopeId);

  if (!envelope) {
    throw new TenantError("not_found", "No such agreement.", 404);
  }

  return envelope;
}

/**
 * How a workspace envelope's guests are invited (envelopes.tenant_routing):
 * "ordered" for every envelope until the column exists, and by default
 * since. A value this app does not know is refused.
 */
export async function readTenantEnvelopeRouting(
  database: DbExecutor,
  envelopeId: string,
): Promise<TenantRouting> {
  if (!(await tenantRoutingColumnsExist(database))) {
    return "ordered";
  }

  const row = await queryOne<{ routing: unknown }>(
    database,
    `SELECT tenant_routing AS routing FROM envelopes WHERE id = $1`,
    [envelopeId],
  );

  if (!row) {
    throw new TenantError("not_found", "No such agreement.", 404);
  }

  if (!isTenantRouting(row.routing)) {
    throw new TenantError(
      "mismatch",
      "This draft was made by a version of the app that invites its guests differently. Nothing is recorded or sent for it here.",
      409,
    );
  }

  return row.routing;
}

export async function listTenantEnvelopes(
  database: DbExecutor,
  workspaceId: string,
): Promise<TenantEnvelopeRow[]> {
  return queryMany<TenantEnvelopeRow>(
    database,
    `SELECT ${ENVELOPE_COLUMNS} FROM envelopes
     WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100`,
    [workspaceId],
  );
}

export type TenantParty = {
  email: string;
  id: string;
  name: string;
  requireEmailCode: boolean;
  signOrder: number;
  signedAt: number | null;
  status: string;
};

export async function listTenantParties(
  database: DbExecutor,
  envelopeId: string,
): Promise<TenantParty[]> {
  return queryMany<TenantParty>(
    database,
    `
      SELECT id, name, email, sign_order AS "signOrder", status,
             require_email_code AS "requireEmailCode", signed_at AS "signedAt"
      FROM signers
      WHERE envelope_id = $1 AND role = 'signer'
      ORDER BY sign_order ASC, id ASC
    `,
    [envelopeId],
  );
}

/** Updates a pending guest without replacing the PDF or its signing fields. */
export async function updateTenantDraftRecipient(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  position: number,
  inputEmail: string,
): Promise<{ position: number; email: string }> {
  const parsed = emailSchema.safeParse(inputEmail);
  if (
    !parsed.success ||
    !Number.isInteger(position) ||
    position < 1 ||
    position > TENANT_V2_MAX_SIGNERS
  ) {
    throw new TenantError(
      "invalid_request",
      "Choose a guest position and enter a valid email address.",
      400,
    );
  }
  await requireTenantTables(context.database);

  return withTransaction(async (tx) => {
    const envelope = await lockTenantEnvelope(
      tx,
      presence.workspace.id,
      envelopeId,
    );
    if (!envelope)
      throw new TenantError("not_found", "No such agreement.", 404);

    const frozen = await queryOne<{ locked: boolean }>(
      tx,
      `SELECT dual_tenant_correction_parent($1) IS NOT NULL
              OR EXISTS (SELECT 1 FROM dual_tenant_agreements WHERE envelope_id = $1)
              AS locked`,
      [envelopeId],
    );
    if (envelope.status !== "draft" || frozen?.locked !== false) {
      throw new TenantError(
        "conflict",
        "Guest email can only change before you record the draft.",
        409,
      );
    }
    const guest = (await listTenantParties(tx, envelopeId)).find(
      (party) => party.signOrder === position,
    );
    if (!guest || guest.status !== "pending" || guest.signedAt !== null) {
      throw new TenantError(
        "invalid_request",
        "Choose a pending guest in this draft.",
        400,
      );
    }

    const email = parsed.data;
    if (guest.email.toLowerCase() === email.toLowerCase()) {
      return { position, email: guest.email };
    }
    const duplicate = await queryOne<{ id: string }>(
      tx,
      "SELECT id FROM signers WHERE envelope_id = $1 AND lower(email) = lower($2)",
      [envelopeId, email],
    );
    if (duplicate) {
      throw new TenantError(
        "conflict",
        "Another guest already uses this email address.",
        409,
      );
    }

    const now = Math.floor(context.now() / 1000);
    const changed = await tx.query(
      `UPDATE signers SET email = $1, updated_at = $2
       WHERE id = $3 AND envelope_id = $4 AND role = 'signer' AND status = 'pending'
       AND signing_token_hash IS NULL AND signed_at IS NULL`,
      [email, now, guest.id, envelopeId],
    );
    if (changed.rowCount !== 1) {
      throw new TenantError(
        "conflict",
        "This guest can no longer be edited in the draft.",
        409,
      );
    }
    await tx.query("UPDATE envelopes SET updated_at = $1 WHERE id = $2", [
      now,
      envelopeId,
    ]);
    await recordAuditEvent(
      {
        actorEmail: null,
        actorType: "sender",
        createdAt: now,
        envelopeId,
        event: "signer_corrected",
        metadata: {
          previousEmail: guest.email,
          previousName: guest.name,
          signerEmail: email,
          signerId: guest.id,
          signerName: guest.name,
          signerOrder: position,
        },
      },
      tx,
    );
    return { position, email };
  }, context.database);
}

/**
 * Deletes a draft that was never sent. Whatever was already made on Dual for
 * it (a template, one object) stays there: Dual keeps its history, and this
 * app never removes a record. Its key, if any, is retired by the caller.
 */
export async function deleteTenantDraft(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
): Promise<void> {
  const envelope = await requireTenantEnvelope(
    context.database,
    presence.workspace.id,
    envelopeId,
  );

  if (envelope.status !== "draft") {
    throw new TenantError(
      "conflict",
      "Only an agreement that was never sent can be deleted.",
      409,
    );
  }

  const deleted = await context.database.query(
    `DELETE FROM envelopes WHERE id = $1 AND workspace_id = $2 AND status = 'draft'`,
    [envelopeId, presence.workspace.id],
  );

  if (deleted.rowCount === 1) {
    await context
      .storage()
      .deleteObject(envelope.sourcePdfKey)
      .catch(() => undefined);
  }
}
