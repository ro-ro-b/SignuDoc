import { oauthToolScopes } from "./scope-challenge.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { verifyIssuedDocumentDigest } from "../../../public/verify/statement/engine.mjs";
import {
  issuedDocumentFile,
  recentDocuments,
} from "../demo-statement/journal.ts";
import {
  DOCUMENT_MAX_PDF_BYTES,
  DOCUMENT_REFERENCE,
  DOCUMENT_TYPES,
  documentVerificationUrl,
} from "../demo-statement/policy.ts";
import {
  documentHistoryItem,
  issueDocument,
  requireDocumentWorkspace,
} from "../demo-statement/service.ts";
import { changeDocumentStatus } from "../demo-statement/document-status.ts";
import { withTenantWorkDeadline } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { domainResult, reading } from "./result.ts";
import type { WorkspaceAuthorize } from "./types.ts";
import { byteRange, fileChunk } from "./workspace-files.ts";

const requestId = z
  .uuidv4()
  .describe("Reuse the same request ID for this exact document and category.");
const publishing = { ...reading, readOnlyHint: false };
const file = z
  .string()
  .min(4)
  .max(4 * Math.ceil(DOCUMENT_MAX_PDF_BYTES / 3))
  .base64();
const fileSha256 = z.string().regex(/^[0-9a-fA-F]{64}$/);
const expectedWorkspaceId = z
  .string()
  .min(1)
  .max(160)
  .optional()
  .describe("Bind this action to the workspace shown in the preview.");
const submission = {
  requestId,
  expectedWorkspaceId,
  documentType: z.enum(DOCUMENT_TYPES).optional(),
  privateTitle: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Optional private title in the issuer workspace."),
};

export function registerDocumentTools(
  server: McpServer,
  authorize: WorkspaceAuthorize,
  origin: string,
) {
  type Input = {
    requestId: string;
    documentType?: (typeof DOCUMENT_TYPES)[number];
    pdfBase64?: string;
    fileSha256?: string;
    privateTitle?: string;
    expectedWorkspaceId?: string;
  };
  const publish = (input: Input) =>
    domainResult(async () => {
      const { context, presence } = await authorize("documents:issue");
      // The shared issuance journal binds the file and type to this request and
      // reconciles native writes. A second command journal would freeze a pending result.
      const { expectedWorkspaceId, ...submissionInput } = input;
      if (expectedWorkspaceId && expectedWorkspaceId !== presence.workspace.id)
        throw new TenantError(
          "conflict",
          "The connected workspace changed. Open a new issuance preview.",
          409,
        );
      const status = await issueDocument(
        withTenantWorkDeadline(context, context.now() + 47_000),
        presence,
        submissionInput,
      );
      return { ...status, verifierUrl: documentVerificationUrl(status.reference, origin) };
    });

  server.registerTool(
    "issue_document",
    {
      description:
        "Issue an unsigned PDF from the connected owner’s Sandbox workspace. The optional document type defaults to Other. SignuDoc derives the issuer from the workspace, embeds a reference, signs the resulting file fingerprint and records issuance on Dual. The same PDF resumes any pending issuance in this workspace and returns its original requestId and reference. Download and share the issued copy. If pending or interrupted, resume with either the submitted or returned request ID.",
      inputSchema: z.strictObject({ ...submission, pdfBase64: file }),
      annotations: publishing,
      _meta: oauthToolScopes("documents:issue"),
    },
    publish,
  );
  server.registerTool(
    "issue_document_proof",
    {
      description:
        "Issue a proof for an original PDF, PNG or JPEG from the connected owner’s Sandbox workspace. Supply the SHA-256 of the exact file bytes and select the purpose: student transcripts, artwork approvals, rental condition records, construction inspections, image licences, insurance claims, product recalls or art certificates. Earlier document types are also supported. SignuDoc signs that fingerprint and records issuance on Dual. Keep the original file and share it with the returned verifier URL. If pending or interrupted, resume with the submitted or returned request ID.",
      inputSchema: z.strictObject({ ...submission, fileSha256 }),
      annotations: publishing,
      _meta: oauthToolScopes("documents:issue"),
    },
    publish,
  );
  server.registerTool(
    "resume_document_issuance",
    {
      description:
        "Reconcile the original issuance request. This can finish a pending Sandbox write. An unknown request ID cannot start an issuance.",
      inputSchema: z.strictObject({ requestId, expectedWorkspaceId }),
      annotations: publishing,
      _meta: oauthToolScopes("documents:issue"),
    },
    publish,
  );
  const reference = z.string().regex(DOCUMENT_REFERENCE);
  const manage = (input: {
    requestId: string;
    reference: string;
    action: "replace" | "withdraw";
    replacementReference?: string;
  }) =>
    domainResult(async () => {
      const { context, presence } = await authorize("documents:manage");
      return changeDocumentStatus(
        withTenantWorkDeadline(context, context.now() + 47_000),
        presence,
        input,
      );
    });
  const transitionRequest = z
    .uuidv4()
    .describe("Reuse this UUID when reconciling the same status change.");
  server.registerTool(
    "replace_issued_document",
    {
      description:
        "Replace an issued file with a distinct current file already issued by the same workspace. This permanently records the original as replaced on Dual. If pending, repeat the same request ID and references.",
      inputSchema: z.strictObject({
        requestId: transitionRequest,
        reference,
        replacementReference: reference,
      }),
      annotations: { ...publishing, destructiveHint: true },
    },
    (input) => manage({ ...input, action: "replace" }),
  );
  server.registerTool(
    "withdraw_issued_document",
    {
      description:
        "Permanently mark an issued file as withdrawn on Dual. The original issuance remains verifiable. If pending, repeat the same request ID and reference.",
      inputSchema: z.strictObject({ requestId: transitionRequest, reference }),
      annotations: { ...publishing, destructiveHint: true },
    },
    (input) => manage({ ...input, action: "withdraw" }),
  );

  server.registerTool(
    "list_issued_documents",
    {
      description:
        "List recent document issuance requests and their status in your authorized issuer workspace.",
      inputSchema: z.strictObject({}),
      annotations: reading,
    },
    () =>
      domainResult(async () => {
        const { context, presence } = await authorize("documents:issue");
        const workspaceId = requireDocumentWorkspace(context, presence);
        const rows = await recentDocuments(context.database, workspaceId);
        return {
          documents: rows.map(documentHistoryItem),
        };
      }),
  );
  server.registerTool(
    "read_issued_document",
    {
      description:
        "Download a range of an issued PDF stored by SignuDoc by reference from your issuer workspace. Decode the base64 bytes and follow nextOffset. Every range includes the full file size and SHA-256.",
      inputSchema: z.strictObject({
        reference: z.string().regex(DOCUMENT_REFERENCE),
        ...byteRange,
      }),
      annotations: reading,
    },
    ({ reference, offset, length }) =>
      domainResult(async () => {
        const { context, presence } = await authorize("documents:issue");
        const workspaceId = requireDocumentWorkspace(context, presence);
        const row = await issuedDocumentFile(
          context.database,
          workspaceId,
          reference,
        );
        if (!row)
          throw new TenantError(
            "not_found",
            "The issued document could not be found in this workspace.",
            404,
          );
        return { reference, ...fileChunk(row.pdf_bytes, offset, length) };
      }),
  );
  server.registerTool(
    "verify_issued_document",
    {
      description:
        "Check a PDF, PNG or JPEG fingerprint (SHA-256) and its SDOC or WCD reference against the signed receipt and the public Dual Sandbox issuance. Use the reference in the issuer’s verifier URL for an issuer-held file. Report the file match, issuerIdentity and documentStatus separately. An unavailable document status cannot establish that the file is current. An exact match alone does not establish a verified organization, and a changed file has no verified issuer identity. This anonymous tool receives the fingerprint and reference only. Use the public verifier or verify_local_issued_document to keep the fingerprint on your device.",
      inputSchema: z.strictObject({
        reference: z.string().regex(/^(SDOC|WCD)-[0-9A-F]{20}$/),
        fileSha256,
      }),
      annotations: reading,
    },
    ({ reference, fileSha256 }) =>
      domainResult(async () => ({
        ...(await verifyIssuedDocumentDigest(
          reference,
          fileSha256.toLowerCase(),
          fetch,
          { receiptOrigin: origin },
        )),
        verifierUrl: documentVerificationUrl(reference, origin),
      })),
  );
}
