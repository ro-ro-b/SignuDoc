import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getWorkspaceEnvelopeDownload } from "../downloads.ts";
import { checkAgreement, runAgreementAction } from "../dual-tenant/actions.ts";
import { readApprovalRoster } from "../dual-tenant/approvers.ts";
import { exportVerifiedWorkspaceAudit } from "../dual-tenant/audit-export.ts";
import {
  createTenantDraft,
  requireTenantEnvelope,
  updateTenantDraftRecipient,
} from "../dual-tenant/draft.ts";
import { buildQuotePdf, QuotePdfError } from "../dual-tenant/quote-pdf.ts";
import {
  readTenantDraftEditor,
  replaceTenantDraftFields,
} from "../dual-tenant/fields.ts";
import { TENANT_DEADLINE_DAYS, TenantError } from "../dual-tenant/protocol.ts";
import {
  createTenantDraftFromTemplate,
  deleteTenantTemplate,
  listTenantTemplates,
  saveTenantTemplate,
} from "../dual-tenant/templates.ts";
import {
  tenantAgreementList,
  tenantAgreementView,
} from "../dual-tenant/view.ts";
import { readMainnetAgreementReview } from "../dual-tenant/mainnet-review.ts";
import { emailSchema, envelopeTitleSchema } from "../schemas/common.ts";
import { fieldPlacementListSchema } from "../schemas/field.ts";
import { MAX_PACKET_DOCUMENTS } from "../types/domain.ts";
import { MAX_LOGO_BYTES } from "../branding.ts";
import { assembleWorkspacePackage } from "../dual-tenant/package-pdf.ts";
import { byteRange, fileChunk } from "./workspace-files.ts";
import {
  agreementPage,
  asOwnerViewer,
  command,
  confirmed,
  digest,
  guest,
  id,
  params,
  readWorkspaceCommand,
  workspaceRegistrar,
  type AuthorizeWorkspace,
  type Owner,
} from "./workspace-command.ts";
import { registerAgreementOperations } from "./workspace-agreement-operations.ts";
import { registerWorkspaceWorkflows } from "./workspace-workflows.ts";

const read = "workspace:read",
  prepare = "agreements:prepare",
  operate = "workspace:operate";
const target = { agreementId: id };
const guests = z.array(guest).min(1).max(10);
const maxPdf = 2 * 1024 * 1024;
const pdfBase64 = z
  .string()
  .min(4)
  .max(4 * Math.ceil(maxPdf / 3))
  .base64();
const field = (f: z.infer<typeof fieldPlacementListSchema>[number]) => ({
  id: f.id,
  signerId: f.signerId,
  type: f.type,
  page: f.page,
  x: f.x,
  y: f.y,
  width: f.width,
  height: f.height,
  required: f.required,
  label: f.label,
  options: f.options,
  groupId: f.groupId,
});
const quoteAmount = z
  .string()
  .regex(
    /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/,
    "Use a non-negative AUD decimal amount, with at most two decimal places.",
  )
  .max(20);
const quoteItem = z.strictObject({
  description: z.string().trim().min(1).max(120),
  amount: quoteAmount,
});

async function agreement(owner: Owner, agreementId: string) {
  const { context, presence } = owner;
  const view = await tenantAgreementView(
    context.database,
    presence.workspace.id,
    agreementId,
    context.now(),
    { role: "owner", walletId: presence.session.row.walletId },
    context,
  );
  // Record IDs and exact stages are evidence. Workspace credentials, private
  // proof openings, invitation capabilities and provider internals stay out.
  const r = view.record;
  return {
    envelope: view.envelope,
    guests: view.guests,
    next: view.next,
    withdrawal: view.withdrawal,
    correction: view.correction,
    approval: view.approval,
    record: r && {
      businessRef: r.businessRef,
      objectId: r.objectId,
      templateId: r.templateId,
      recordVersion: r.recordVersion,
      published: r.published,
      released: r.released,
      privateReceipt: r.privateReceipt,
      stages: r.stages.map(
        ({ stage, state, actionId, nonce, attempts, confirmedAt }) => ({
          stage,
          state,
          actionId,
          nonce,
          attempts,
          confirmedAt,
        }),
      ),
      closure: r.closure && {
        state: r.closure.state,
        review: r.closure.review,
      },
      verifyPath: r.verifyPath,
    },
  };
}

async function act(
  owner: Owner,
  agreementId: string,
  action: string,
  body: Record<string, unknown>,
) {
  const { context, presence } = owner;
  let change: Awaited<ReturnType<typeof runAgreementAction>> = {};
  if (action === "check") {
    await checkAgreement(
      { ...context, settleDelaysMs: [] },
      presence,
      agreementId,
      { submitHeld: body.submitHeld === true, revocationScope: "agreement" },
    );
  } else {
    change = await runAgreementAction(
      context,
      presence,
      agreementId,
      { ...body, action },
      { ipAddress: null, userAgent: "SignuDoc workspace MCP" },
    );
  }
  if (change.deleted) return { agreementId, deleted: true };
  const view = await agreement(owner, agreementId);
  return {
    agreementId,
    status: view.envelope.status,
    reference: view.record?.businessRef,
    objectId: view.record?.objectId,
    stages: view.record?.stages,
    approval: view.approval?.state,
    withdrawal: view.withdrawal,
    correction: view.correction,
    delivery: change.sent?.delivery,
    deliveries: change.sent?.deliveries?.map(({ position, outcome }) => ({
      position,
      outcome,
    })),
    expiresAt: change.sent?.expiresAt,
  };
}

export function registerWorkspaceTools(
  server: McpServer,
  authorize: AuthorizeWorkspace,
  origin: string,
) {
  const register = workspaceRegistrar(server, authorize, origin);
  register(
    "get_workspace_request",
    read,
    "Inspect an earlier MCP command. An unconfirmed request must be reconciled against its target before another command.",
    params({ requestId: id }),
    async (owner, { requestId }) => {
      const entry = await readWorkspaceCommand(owner, requestId);
      return {
        requestId,
        tool: entry.tool,
        state: entry.outcome
          ? entry.outcome.error
            ? "requires_review"
            : "returned"
          : "unconfirmed",
        outcome: entry.outcome?.data,
      };
    },
  );
  register(
    "list_workspace_agreements",
    read,
    "List the workspace’s 100 most recent agreements, their references and recorded release state.",
    params({}),
    async ({ context, presence }) => ({
      agreements: await tenantAgreementList(
        context.database,
        presence.workspace.id,
        context.now(),
      ),
    }),
  );
  register(
    "get_workspace_agreement",
    read,
    "Read a workspace agreement, its guest order, approvals, exact record IDs, progress and next step.",
    params(target),
    (owner, { agreementId }) => agreement(owner, agreementId),
  );
  register(
    "list_agreement_templates",
    read,
    "List the workspace templates, role names, routing and required approvals.",
    params({}),
    async ({ context, presence }) => ({
      templates: await listTenantTemplates(
        context.database,
        presence.workspace.id,
      ),
    }),
  );
  register(
    "list_agreement_approvers",
    read,
    "Read the workspace’s accepted approvers from Dual.",
    params({}),
    async ({ context, presence }) => ({
      approvers: (await readApprovalRoster(context, presence)).map(
        ({ label, walletId }) => ({ label, walletId }),
      ),
    }),
  );
  register(
    "create_document_draft",
    prepare,
    "Create one unsent SignuDoc quote draft from structured AUD line items. This only saves a private workspace draft: it does not record, send, charge fees or contact the signer.",
    command({
      documentType: z.literal("quote"),
      reference: z.string().trim().min(1).max(32),
      seller: z.string().trim().min(1).max(80),
      customer: z.string().trim().min(1).max(80),
      items: z.array(quoteItem).min(1).max(12),
      notes: z.string().trim().max(500).optional(),
      signer: guest,
    }),
    async (
      { context, presence },
      { reference, seller, customer, items, notes, signer },
    ) => {
      let quote: Awaited<ReturnType<typeof buildQuotePdf>>;
      try {
        quote = await buildQuotePdf({
          reference,
          seller,
          customer,
          items,
          notes,
        });
      } catch (error) {
        if (error instanceof QuotePdfError)
          throw new TenantError("invalid_request", error.message, 400);
        throw error;
      }
      const draft = await createTenantDraft(context, presence, {
        title: quote.title,
        filename: quote.filename,
        pdf: quote.pdf,
        guests: [signer],
        recordVersion: 2,
      });
      return {
        agreementId: draft.envelopeId,
        status: "draft",
        total: quote.total,
        reviewUrl: new URL(
          agreementPage({ agreementId: draft.envelopeId }),
          origin,
        ).href,
      };
    },
  );
  register(
    "create_agreement_draft",
    prepare,
    "Save an unsent draft from one base64-encoded PDF up to 2 MiB. Supply its title and 1–10 guests in signing order. Use the workspace upload screen for larger PDFs.",
    command({
      title: envelopeTitleSchema,
      filename: z.string().min(1).max(180),
      pdfBase64,
      guests: z
        .array(
          guest.extend({
            signingWalletAddress: z
              .string()
              .regex(/^0x[0-9a-fA-F]{40}$/)
              .optional(),
          }),
        )
        .min(1)
        .max(10),
      signaturePage: z.number().int().positive().optional(),
      signerAssurance: z
        .enum(["eideasy-certificate-v1", "sk-smart-id-demo-v1"])
        .optional(),
    }),
    async (
      { context, presence },
      { title, filename, pdfBase64, guests, signaturePage, signerAssurance },
    ) => {
      const pdf = Buffer.from(pdfBase64, "base64");
      if (pdf.byteLength > maxPdf)
        throw new TenantError(
          "invalid_request",
          "Use the workspace upload screen for PDFs larger than 2 MiB.",
          413,
        );
      const draft = await createTenantDraft(context, presence, {
        title,
        filename,
        pdf,
        guests,
        recordVersion: 2,
        signaturePage,
        signerAssurance,
      });
      return { agreementId: draft.envelopeId, status: "draft" };
    },
  );
  register(
    "create_agreement_packet_draft",
    prepare,
    "Combine 2–25 ordered source PDFs and an optional PNG/JPEG cover logo into one unsent agreement. SignuDoc generates the cover, counts the pages and records the original and combined file fingerprints. Inline inputs together may use up to 2 MiB.",
    command({
      title: envelopeTitleSchema,
      guests,
      signaturePage: z.number().int().positive().optional(),
      documents: z
        .array(
          z.strictObject({
            filename: z.string().trim().min(1).max(180),
            pdfBase64,
          }),
        )
        .min(2)
        .max(MAX_PACKET_DOCUMENTS),
      coverTitle: envelopeTitleSchema.optional(),
      coverColor: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
      coverLogoBase64: z
        .string()
        .min(4)
        .max(4 * Math.ceil(MAX_LOGO_BYTES / 3))
        .base64()
        .optional(),
    }),
    async (
      { context, presence },
      {
        title,
        guests,
        signaturePage,
        documents,
        coverTitle,
        coverColor,
        coverLogoBase64,
      },
    ) => {
      const totalBytes =
        documents.reduce(
          (size, doc) => size + Buffer.byteLength(doc.pdfBase64, "base64"),
          0,
        ) +
        (coverLogoBase64 ? Buffer.byteLength(coverLogoBase64, "base64") : 0);
      if (totalBytes > maxPdf)
        throw new TenantError(
          "invalid_request",
          "Use the workspace upload screen for packets with more than 2 MiB of input files.",
          413,
        );
      const files = documents.map(
        ({ filename, pdfBase64 }) =>
          new File(
            [Uint8Array.from(Buffer.from(pdfBase64, "base64"))],
            filename,
            { type: "application/pdf" },
          ),
      );
      const logo = coverLogoBase64
        ? new File(
            [Uint8Array.from(Buffer.from(coverLogoBase64, "base64"))],
            "cover-logo",
          )
        : null;
      const packet = await assembleWorkspacePackage(files, {
        title: coverTitle ?? title,
        color: coverColor,
        logo,
        workspace: presence.workspace.organizationName,
      });
      const made = await createTenantDraft(context, presence, {
        ...packet,
        title,
        guests,
        signaturePage,
        recordVersion: 2,
      });
      return {
        agreementId: made.envelopeId,
        status: "draft",
        combinedSha256: packet.documentPackage.combined_sha256,
        documentCount: packet.documentPackage.documents.length,
      };
    },
  );
  register(
    "create_draft_from_template",
    prepare,
    "Create an unsent draft using the template's PDF, layout, roles and approval policy. Supply each new guest in role order.",
    command({
      templateId: id,
      title: envelopeTitleSchema,
      guests,
      routingValue: z.number().int().min(0).max(999999999).optional(),
    }),
    async (
      { context, presence },
      { templateId, title, guests, routingValue },
    ) => {
      const draft = await createTenantDraftFromTemplate(
        context,
        presence,
        templateId,
        { title, guests, routingValue },
      );
      return { agreementId: draft.envelopeId, status: "draft" };
    },
  );
  register(
    "get_draft_fields",
    read,
    "Inspect the editable draft's guest IDs, page count and field coordinates before editing.",
    params(target),
    async ({ context, presence }, { agreementId }) => {
      const editor = await readTenantDraftEditor(
        context.database,
        presence.workspace.id,
        agreementId,
      );
      if (!editor)
        throw new TenantError("not_found", "No such agreement.", 404);
      if (!editor.editable) return { agreementId, editable: false };
      const { title, pageCount, signers, fields } = editor.record;
      return {
        agreementId,
        editable: true,
        title,
        pageCount,
        signers: signers.map(({ id, order, name, email }) => ({
          id,
          order,
          name,
          email,
        })),
        fields: fields.map(field),
      };
    },
  );
  register(
    "update_draft_recipient",
    prepare,
    "Change one recipient email on an unsent draft. This updates no name, document, fields, record or invitation; review the returned digest again before recording.",
    command({
      ...target,
      position: z.number().int().min(1).max(10),
      email: emailSchema,
    }),
    async ({ context, presence }, { agreementId, position, email }) => {
      const recipient = await updateTenantDraftRecipient(
        context,
        presence,
        agreementId,
        position,
        email,
      );
      const review = await readMainnetAgreementReview(
        context,
        presence,
        agreementId,
      );
      return {
        agreementId,
        status: "draft",
        recipient,
        review: {
          digest: review.digest,
          signingNetwork: review.signingNetwork,
        },
      };
    },
  );
  register(
    "replace_draft_fields",
    prepare,
    "Replace the entire field layout on an unrecorded draft. Coordinates are fractions of a page (0–1). Use signer IDs from get_draft_fields.",
    command({ ...target, fields: fieldPlacementListSchema.max(1000) }),
    async ({ context, presence }, { agreementId, fields }) => {
      const saved = await replaceTenantDraftFields(
        context,
        presence,
        agreementId,
        { fields },
      );
      return {
        agreementId,
        updatedAt: saved.updatedAt,
        fieldCount: saved.fields.length,
      };
    },
  );
  register(
    "save_agreement_template",
    prepare,
    "Save this agreement’s source PDF and field layout as a reusable template. Set routing, role labels and optional approvers.",
    command({
      ...target,
      name: envelopeTitleSchema,
      roleNames: z
        .array(z.string().trim().min(1).max(60))
        .min(1)
        .max(10)
        .optional(),
      routing: z
        .enum(["ordered", "parallel", "mixed", "conditional"])
        .optional(),
      groups: z.array(z.number().int().min(1).max(10)).max(10).optional(),
      threshold: z.number().int().positive().max(999999999).optional(),
      approvalRequired: z.boolean().optional(),
      approverWalletId: z.string().min(1).max(128).optional(),
      approvalRoute: z
        .array(
          z.discriminatedUnion("kind", [
            z.strictObject({ kind: z.literal("owner") }),
            z.strictObject({
              kind: z.literal("member"),
              walletId: z.string().min(1).max(128),
            }),
          ]),
        )
        .min(2)
        .max(5)
        .optional(),
    }),
    async ({ context, presence }, { agreementId, requestId: _, ...input }) => {
      void _;
      const saved = await saveTenantTemplate(
        context,
        presence,
        agreementId,
        input,
      );
      return { templateId: saved.id };
    },
  );
  register(
    "delete_agreement_template",
    operate,
    "Delete one reusable template and its saved PDF after explicit confirmation.",
    command({ templateId: id, confirm: confirmed }),
    async ({ context, presence }, { templateId }) => {
      await deleteTenantTemplate(context, presence, templateId);
      return { templateId, deleted: true };
    },
    { destructive: true },
  );
  register(
    "record_agreement",
    operate,
    "Record the confirmed draft. Pass review.digest from review_agreement_network_actions after reviewing the exact draft. Changed drafts require a fresh review. On Mainnet, use the authenticated workspace's separate owner fee review; this connector cannot approve it. Read the returned issuance stage before sending.",
    command({ ...target, reviewDigest: digest, confirm: confirmed }),
    (owner, { agreementId, reviewDigest }) =>
      act(owner, agreementId, "record", { draftReviewSha256: reviewDigest }),
    { sandboxPage: agreementPage },
  );
  register(
    "send_agreement",
    operate,
    "Send this recorded agreement and deliver its actual invitations. The owner must confirm these recipients and permitted electronic use. On Mainnet, use the authenticated workspace's separate owner fee review; this connector cannot approve it. Unknown delivery requires readback.",
    command({
      ...target,
      confirm: confirmed,
      expiresInDays: z
        .number()
        .int()
        .min(TENANT_DEADLINE_DAYS.min)
        .max(TENANT_DEADLINE_DAYS.max)
        .optional(),
      closureDeadline: z.number().int().positive().optional(),
    }),
    (owner, { agreementId, confirm, expiresInDays, closureDeadline }) =>
      act(owner, agreementId, "send", {
        confirm,
        expiresInDays,
        closureDeadline,
      }),
    { sandboxPage: agreementPage },
  );
  register(
    "advance_agreement",
    operate,
    "Check Dual and advance only the agreement stages that are due. Due notifications may be sent. A refused stage is held unless the owner explicitly confirms submitHeld.",
    command({
      ...target,
      confirm: confirmed,
      submitHeld: z.boolean().default(false),
    }),
    (owner, { agreementId, submitHeld }) =>
      act(owner, agreementId, "check", { submitHeld }),
    { sandboxPage: agreementPage },
  );
  register(
    "decide_agreement_approval",
    operate,
    "Approve or reject only the current owner's eligible approval step. A named member must use their own account.",
    command({
      ...target,
      decision: z.enum(["approve", "reject"]),
      confirm: confirmed,
    }),
    (owner, { agreementId, decision, confirm }) =>
      act(owner, agreementId, decision, { confirm }),
    { sandboxPage: agreementPage, destructive: true },
  );
  register(
    "correct_agreement_recipient",
    operate,
    "Confirm a correction for one guest position and new email. The domain withdraws the original and links the corrected draft when eligible.",
    command({
      ...target,
      position: z.number().int().min(1).max(10),
      email: emailSchema,
      confirm: confirmed,
    }),
    (owner, { agreementId, position, email, confirm }) =>
      act(owner, agreementId, "correct", { position, email, confirm }),
    { sandboxPage: agreementPage, destructive: true },
  );
  for (const [tool, action, description] of [
    [
      "resume_recipient_correction",
      "resume_correction",
      "Finish the same saved recipient correction and read back the linked replacement.",
    ],
    [
      "withdraw_agreement",
      "withdraw",
      "Withdraw the named sent agreement on Dual after confirmation. Its guests lose the ability to sign.",
    ],
    [
      "delete_agreement_draft",
      "delete",
      "Delete this unsent draft and retire its existing agreement authority after confirmation.",
    ],
  ] as const) {
    register(
      tool,
      operate,
      description,
      command({ ...target, confirm: confirmed }),
      (owner, { agreementId, confirm }) =>
        act(owner, agreementId, action, { confirm }),
      { sandboxPage: agreementPage, destructive: true },
    );
  }
  register(
    "attest_agreement_closure",
    operate,
    "Attest a captured closure after reviewing the exact closure digest from the agreement.",
    command({ ...target, review: digest, confirm: confirmed }),
    (owner, { agreementId, review, confirm }) =>
      act(owner, agreementId, "attest_closure", { confirm, review }),
    { sandboxPage: agreementPage },
  );
  register(
    "read_agreement_document",
    read,
    "Read the source PDF, or the released sealed PDF or evidence file, in bounded base64 chunks. Returns the whole-file SHA-256 and next byte offset.",
    params({
      ...target,
      file: z.enum(["source", "signed", "evidence"]),
      ...byteRange,
    }),
    async ({ context, presence }, { agreementId, file, offset, length }) => {
      if (file === "source") {
        const e = await requireTenantEnvelope(
          context.database,
          presence.workspace.id,
          agreementId,
        );
        const { body } = await context.storage().getObject(e.sourcePdfKey);
        return {
          agreementId,
          filename: e.sourcePdfFilename,
          contentType: "application/pdf",
          ...fileChunk(body, offset, length),
        };
      }
      const release = await getWorkspaceEnvelopeDownload(
        presence.workspace.id,
        agreementId,
        file,
        { database: context.database },
      );
      const bytes =
        "body" in release
          ? release.body
          : (await context.storage().getObject(release.key)).body;
      return {
        agreementId,
        filename: release.fileName,
        contentType: release.contentType,
        ...fileChunk(bytes, offset, length),
      };
    },
  );
  register(
    "read_agreement_audit",
    read,
    "Verify the agreement's recorded stage and read its owner-authorized audit CSV as bounded base64 chunks.",
    params({ ...target, ...byteRange }),
    async (owner, { agreementId, offset, length }) => {
      const file = await exportVerifiedWorkspaceAudit(
        owner.context,
        asOwnerViewer(owner),
        agreementId,
      );
      return {
        agreementId,
        filename: file.fileName,
        contentType: "text/csv",
        ...fileChunk(Buffer.from(file.body, "utf8"), offset, length),
      };
    },
  );
  registerAgreementOperations(register, origin);
  registerWorkspaceWorkflows(register);
}
