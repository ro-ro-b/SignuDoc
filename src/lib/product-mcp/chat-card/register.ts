import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SignuDocApp } from "../../signudoc-app.ts";
import { signuDocAppLinks } from "../../signudoc-app-links.ts";
import { uuid } from "../../private-agent-room/protocol.ts";
import { domainResult, reading } from "../result.ts";
import type { WorkspaceAuthorize } from "../types.ts";
import { quoteAttachmentInput } from "./attachment.ts";
import { agreementCard, issuedCard, jobCard } from "./records.ts";
import { purchaseCard } from "./purchase.ts";
import {
  quoteComparisonCard,
  quoteComparisonOutput,
} from "./quote-comparison.ts";
import {
  cardWidgetHtml,
  cardWidgetLinkOrigins,
  renderCardWidget,
} from "./widget.ts";

export const cardUri = "ui://signudoc/sandbox/record-v2.html";
const mimeType = "text/html;profile=mcp-app";
export function registerChatCards(
  server: McpServer,
  authorize: WorkspaceAuthorize,
  app: SignuDocApp,
  origin: string,
) {
  const local = process.env.SIGNUDOC_LOCAL_INSTALL === "1";
  const links = local ? signuDocAppLinks() : {};
  const allowedOrigins = local
    ? [...new Set([origin, ...Object.values(links)])]
    : [...cardWidgetLinkOrigins];
  const html = local
    ? renderCardWidget(allowedOrigins, links.issuance ?? origin)
    : cardWidgetHtml;
  const meta = {
    ui: { resourceUri: cardUri },
    "openai/outputTemplate": cardUri,
  };
  const resourceMeta = {
    ui: {
      prefersBorder: true,
      csp: {
        connectDomains: [],
        resourceDomains: [],
        redirectDomains: allowedOrigins,
      },
    },
  };
  // Conversations can retain the previous tool descriptor after a release.
  for (const [name, uri] of [
    ["signudoc-record", cardUri],
    ["signudoc-record-v1", "ui://signudoc/sandbox/record-v1.html"],
  ]) {
    server.registerResource(
      name,
      uri,
      { title: "SignuDoc record", mimeType },
      async () => ({
        contents: [
          { uri, mimeType, text: html, _meta: resourceMeta },
        ],
      }),
    );
  }
  if (app === "issuance") {
    server.registerTool(
      "show_issued_document",
      {
        title: "Show an issued document",
        description:
          "Display the Sandbox verification card for an issued PDF, PNG or JPEG. A reference alone opens the public verifier. Supply a fingerprint only when it belongs to the actual file. The response distinguishes file match, issuer identity and document status.",
        inputSchema: z
          .strictObject({
            reference: z
              .string()
              .regex(/^(SDOC|WCD)-[0-9A-F]{20}$/)
              .optional(),
            fileSha256: z
              .string()
              .regex(/^[a-f0-9]{64}$/i)
              .optional(),
          })
          .refine(
            (v) => !v.fileSha256 || !!v.reference,
            "A fingerprint needs its issuance reference.",
          ),
        annotations: reading,
        _meta: meta,
      },
      ({ reference, fileSha256 }) =>
        domainResult(async () => ({
          card: await issuedCard(origin, reference, fileSha256),
        })),
    );
  }
  if (app === "agreements") {
    server.registerTool(
      "show_agreement",
      {
        title: "Show agreements",
        description:
          "Display a private Sandbox agreement, signer progress and next step. Omit the agreement ID to show recent agreements, or use list_workspace_agreements to resolve the requested title or reference.",
        inputSchema: z.strictObject({ agreementId: uuid.optional() }),
        annotations: reading,
        _meta: meta,
      },
      ({ agreementId }) =>
        domainResult(async () => ({
          card: await agreementCard(authorize, origin, agreementId),
        })),
    );
  }
  if (app === "agents") {
    server.registerTool(
      "show_agent_job",
      {
        title: "Show a private agent job",
        description:
          "Display a buyer's private Sandbox job and accepted file and receipt when available. Omit the ID to see recent jobs. For purchase requests and quote changes, use show_purchase_changes.",
        inputSchema: z.strictObject({ jobId: uuid.optional() }),
        annotations: reading,
        _meta: meta,
      },
      ({ jobId }) =>
        domainResult(async () => ({
          card: await jobCard(authorize, origin, jobId),
        })),
    );
    server.registerTool(
      "show_purchase_changes",
      {
        title: "Show purchase request changes",
        description:
          "Use when a buyer asks what changed on a Sandbox purchase request such as PUR-00003. Look up the exact reference in the connected buyer workspace and display the recorded changes, terms, and whether the draft is still awaiting a decision. Never assume a supplier submitted a revision.",
        inputSchema: z.strictObject({
          reference: z
            .string()
            .trim()
            .min(2)
            .max(80)
            .describe(
              "Exact purchase request number or linked quote reference from the user.",
            ),
        }),
        annotations: reading,
        _meta: meta,
      },
      ({ reference }) =>
        domainResult(async () => ({
          card: await purchaseCard(authorize, reference, origin),
        })),
    );
    server.registerTool(
      "compare_attached_quote",
      {
        title: "Compare an attached quote PDF",
        description:
          "Read the buyer's attached PDF and compare it with the latest saved quote for the exact Sandbox purchase request or quote reference. Show delivery, the buyer deadline, delivered price, GST and freight, attachment provenance and the quote version the signed desk review covers. This tool changes no records. Pass the actual attachment using the file input.",
        inputSchema: quoteAttachmentInput,
        outputSchema: quoteComparisonOutput,
        annotations: reading,
        _meta: { ...meta, "openai/fileParams": ["file"] },
      },
      (input) =>
        domainResult(async () => ({
          card: await quoteComparisonCard(
            authorize,
            input,
            origin,
            "quote-comparison",
          ),
        })),
    );
    server.registerTool(
      "draft_quote_re_review",
      {
        title: "Draft a desk re-review request",
        description:
          "Use the buyer's actual attached quote PDF and signed Sandbox desk review to prepare an unsent re-review request in this conversation. Re-read the exact purchase request or quote reference and its current saved versions. This tool never sends a message, creates a job, or changes a purchase request or quote. Pass the attachment itself using the file input.",
        inputSchema: quoteAttachmentInput,
        outputSchema: quoteComparisonOutput,
        annotations: reading,
        _meta: { ...meta, "openai/fileParams": ["file"] },
      },
      (input) =>
        domainResult(async () => ({
          card: await quoteComparisonCard(
            authorize,
            input,
            origin,
            "quote-review-draft",
          ),
        })),
    );
  }
}
