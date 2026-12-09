import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  AddressBookError,
  createAddressBookContact,
  updateAddressBookContact,
  listAddressBookContacts,
} from "../address-book.ts";
import { getDb, queryOne, withTransaction } from "../db/connection.ts";
import {
  getEnvelopeReport,
  reportStatusFilters,
  reportDeadlineFilters,
} from "../envelope-report.ts";
import {
  EnvelopeMutationError,
  getEnvelopeDetailDataForUser,
  readClassicSendReview,
  sendDraftEnvelope,
} from "../envelopes.ts";
import { getClientIpAddress } from "../security/request.ts";
import { consumeRateLimit } from "../security/rate-limit.ts";
import { verifyAuditChain } from "../services/audit.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import {
  createDraftFromTemplate,
  listTemplatesForUser,
  getUseTemplateDataForUser,
  saveEnvelopeAsTemplate,
  TemplateError,
} from "../templates.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  authorizeClassicMcp,
  ClassicMcpError,
  type ClassicScope,
  type ClassicSender,
} from "./grants.ts";
import { classicMcpOrigin } from "./installation.ts";

const id = z.string().trim().min(1).max(200);
const name = z.string().trim().min(1).max(120);
const email = z.email().max(320);
const req = z
  .uuid()
  .describe(
    "A new UUID for this exact change. Keep it to recover the same result.",
  );
type SafeOutput = Record<string, unknown>;

/** At-most-once dispatch across processes, including a lost response. */
async function once(
  userId: string,
  operation: string,
  input: { requestId: string },
  execute: () => Promise<SafeOutput>,
): Promise<SafeOutput> {
  const database = getDb();
  const digest = hashOpaqueToken(canonicalJson(input));
  const claim = await database.query(
    `insert into classic_account_mcp_operations(user_id,request_id,operation,input_hash)
    values($1,$2,$3,$4) on conflict do nothing`,
    [userId, input.requestId, operation, digest],
  );
  if (claim.rowCount !== 1) {
    const existing = await queryOne<{
      operation: string;
      input_hash: string;
      result: SafeOutput | null;
    }>(
      database,
      "select operation,input_hash,result from classic_account_mcp_operations where user_id=$1 and request_id=$2",
      [userId, input.requestId],
    );
    if (
      !existing ||
      existing.operation !== operation ||
      existing.input_hash !== digest
    )
      throw new ClassicMcpError(
        "This request ID belongs to different details.",
        409,
      );
    if (existing.result) return existing.result;
    throw new ClassicMcpError(
      "This request was already claimed. Check your account records to reconcile the outcome.",
      409,
    );
  }
  const result = await execute();
  await database.query(
    "update classic_account_mcp_operations set result=$3::jsonb where user_id=$1 and request_id=$2",
    [userId, input.requestId, JSON.stringify(result)],
  );
  return result;
}

export function registerClassicMcpTools(server: McpServer, request: Request) {
  if (!classicMcpOrigin()) return;
  async function run(
    scope: ClassicScope,
    execute: (user: ClassicSender) => Promise<unknown>,
  ): Promise<CallToolResult> {
    try {
      const sender = await authorizeClassicMcp(request, scope);
      if (
        !(
          await consumeRateLimit({
            key: "classic-mcp:" + scope + ":" + sender.id,
            limit: scope === "classic:read" ? 120 : 30,
            windowMs: 60_000,
          })
        ).allowed
      )
        throw new ClassicMcpError(
          "Too many requests. Try again in a minute.",
          429,
        );
      const value = await execute(sender);
      return { content: [{ type: "text", text: JSON.stringify(value) }] };
    } catch (error) {
      const safe =
        error instanceof ClassicMcpError ||
        error instanceof AddressBookError ||
        error instanceof TemplateError ||
        error instanceof EnvelopeMutationError;
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: safe
              ? error.message
              : "The account could not confirm this request. Check your records before retrying a change.",
          },
        ],
      };
    }
  }
  const readOnly = { readOnlyHint: true };
  server.registerTool(
    "classic_list_contacts",
    {
      description: "Search the signed-in sender account’s address book.",
      annotations: readOnly,
      inputSchema: {
        search: z.string().max(160).optional(),
        offset: z.number().int().min(0).max(100000).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    (args) =>
      run("classic:read", (user) => listAddressBookContacts(user.id, args)),
  );
  server.registerTool(
    "classic_save_contact",
    {
      description: "Add or update a contact in this sender account.",
      inputSchema: {
        requestId: req,
        contactId: id.optional(),
        name,
        email,
        organization: z.string().max(120).optional(),
      },
    },
    (args) =>
      run("classic:prepare", (user) =>
        once(user.id, "save-contact", args, async () => {
          const contact = args.contactId
            ? await updateAddressBookContact(user.id, args.contactId, args)
            : await createAddressBookContact(user.id, args);
          return { contact: { id: contact.id } };
        }),
      ),
  );
  server.registerTool(
    "classic_list_templates",
    {
      description:
        "List this account’s saved agreement templates and signer roles.",
      annotations: readOnly,
      inputSchema: {},
    },
    () => run("classic:read", (user) => listTemplatesForUser(user.id)),
  );
  server.registerTool(
    "classic_get_template",
    {
      description: "Inspect an account template and its ordered signer roles.",
      annotations: readOnly,
      inputSchema: { templateId: id },
    },
    (args) =>
      run("classic:read", async (user) => {
        const template = await getUseTemplateDataForUser(
          user.id,
          args.templateId,
        );
        if (!template) throw new ClassicMcpError("Template not found.", 404);
        return template;
      }),
  );
  server.registerTool(
    "classic_prepare_envelope",
    {
      description:
        "Prepare an unsent account envelope from a saved template. Supply one person per template role in order.",
      inputSchema: {
        requestId: req,
        templateId: id,
        title: z.string().trim().min(1).max(160),
        signers: z.array(z.object({ name, email })).min(1).max(10),
      },
    },
    (args) =>
      run("classic:prepare", (user) =>
        once(user.id, "prepare-envelope", args, async () => {
          const draft = await createDraftFromTemplate(
            user.id,
            args.templateId,
            { title: args.title, signers: args.signers },
          );
          const detail = await getEnvelopeDetailDataForUser(
            user.id,
            draft.envelopeId,
          );
          if (detail?.status !== "draft")
            throw new ClassicMcpError(
              "Check the account to confirm this draft.",
              409,
            );
          return { ...draft, status: detail.status };
        }),
      ),
  );
  server.registerTool(
    "classic_save_template",
    {
      description:
        "Save a template from an envelope owned by this sender. Fields and signing roles carry over.",
      inputSchema: {
        requestId: req,
        envelopeId: id,
        name: z.string().trim().min(1).max(160),
        roleNames: z
          .array(z.string().trim().min(1).max(60))
          .min(1)
          .max(10)
          .optional(),
      },
    },
    (args) =>
      run("classic:prepare", (user) =>
        once(user.id, "save-template", args, async () => {
          const template = await saveEnvelopeAsTemplate(
            user.id,
            args.envelopeId,
            {
              name: args.name,
              roleNames: args.roleNames,
            },
          );
          return { template: { id: template.id } };
        }),
      ),
  );
  server.registerTool(
    "classic_list_envelopes",
    {
      description:
        "List one page of this account’s envelopes with their current signing status.",
      annotations: readOnly,
      inputSchema: {
        page: z.number().int().positive().optional(),
        status: z.enum(reportStatusFilters).optional(),
        title: z.string().max(160).optional(),
      },
    },
    (args) =>
      run("classic:read", async (user) => {
        const report = await getEnvelopeReport(user.id, args);
        return {
          page: report.page,
          pageCount: report.pageCount,
          matchingCount: report.matchingCount,
          envelopes: report.rows,
        };
      }),
  );
  server.registerTool(
    "classic_get_envelope",
    {
      description:
        "Read a sender-owned envelope, its named recipients and progress.",
      annotations: readOnly,
      inputSchema: { envelopeId: id },
    },
    (args) =>
      run("classic:read", async (user) => {
        const detail = await getEnvelopeDetailDataForUser(
          user.id,
          args.envelopeId,
        );
        if (!detail) throw new ClassicMcpError("Envelope not found.", 404);
        return {
          envelopeId: detail.envelopeId,
          title: detail.title,
          status: detail.status,
          signers: detail.signers,
          copyRecipients: detail.copyRecipients,
          deadline: detail.deadline,
        };
      }),
  );
  server.registerTool(
    "classic_get_report",
    {
      description:
        "Get status counts and a filtered page of this account’s envelope report.",
      annotations: readOnly,
      inputSchema: {
        page: z.number().int().positive().optional(),
        status: z.enum(reportStatusFilters).optional(),
        deadline: z.enum(reportDeadlineFilters).optional(),
        title: z.string().max(160).optional(),
        recipient: z.string().max(160).optional(),
      },
    },
    (args) => run("classic:read", (user) => getEnvelopeReport(user.id, args)),
  );
  server.registerTool(
    "classic_get_envelope_audit",
    {
      description:
        "Read an owned envelope’s audit timeline and verify its stored audit chain.",
      annotations: readOnly,
      inputSchema: {
        envelopeId: id,
        offset: z.number().int().min(0).max(100_000).optional(),
      },
    },
    (args) =>
      run("classic:read", (user) =>
        withTransaction(async (tx) => {
          const locked = await tx.query(
            "select id from envelopes where user_id=$1 and id=$2 for share",
            [user.id, args.envelopeId],
          );
          if (locked.rowCount !== 1)
            throw new ClassicMcpError("Envelope not found.", 404);
          const detail = await getEnvelopeDetailDataForUser(
            user.id,
            args.envelopeId,
            tx,
          );
          if (!detail) throw new ClassicMcpError("Envelope not found.", 404);
          const offset = args.offset ?? 0;
          return {
            envelopeId: detail.envelopeId,
            total: detail.timeline.length,
            offset,
            events: detail.timeline.slice(offset, offset + 50),
            chain: await verifyAuditChain(args.envelopeId, tx),
          };
        }),
      ),
  );
  server.registerTool(
    "classic_review_envelope",
    {
      description:
        "Review the exact draft document fingerprint, signer order and fields before sending.",
      annotations: readOnly,
      inputSchema: { envelopeId: id },
    },
    (args) =>
      run("classic:read", (user) =>
        readClassicSendReview(user.id, args.envelopeId),
      ),
  );
  server.registerTool(
    "classic_send_envelope",
    {
      description:
        "Send a reviewed classic envelope and its normal first email invitation. Confirm the permitted use and exact review digest.",
      inputSchema: {
        requestId: req,
        envelopeId: id,
        reviewSha256: z.string().regex(/^[a-f0-9]{64}$/),
        permittedUseConfirmed: z.literal(true),
        expiresInDays: z.number().int().min(1).max(365).optional(),
        reminderIntervalDays: z.number().int().min(1).max(30).optional(),
        signatureLevel: z.enum(["simple", "advanced", "qualified"]).optional(),
      },
    },
    (args) =>
      run("classic:send", (user) =>
        once(user.id, "send-envelope", args, async () => {
          if (
            !(
              await consumeRateLimit({
                key: "envelope-send:" + user.id,
                limit: 10,
                windowMs: 3_600_000,
              })
            ).allowed
          )
            throw new ClassicMcpError(
              "This account reached its hourly sending limit.",
              429,
            );
          const sent = await sendDraftEnvelope(user.id, args.envelopeId, {
            expectedReviewSha256: args.reviewSha256,
            expiresInDays: args.expiresInDays,
            reminderIntervalDays: args.reminderIntervalDays,
            signatureLevel: args.signatureLevel,
            senderName: user.name || user.email,
            senderEmail: user.email,
            ipAddress: getClientIpAddress(request.headers),
            userAgent: "SignuDoc classic MCP",
          });
          const detail = await getEnvelopeDetailDataForUser(
            user.id,
            args.envelopeId,
          );
          if (!detail || detail.status === "draft")
            throw new ClassicMcpError(
              "Read the envelope to reconcile its sending status.",
              409,
            );
          return {
            envelopeId: sent.envelopeId,
            sentAt: sent.sentAt,
            expiresAt: sent.expiresAt,
            status: detail.status,
          };
        }),
      ),
  );
}
