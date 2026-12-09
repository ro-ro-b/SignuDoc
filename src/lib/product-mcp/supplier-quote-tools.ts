import { oauthToolScopes } from "./scope-challenge.ts";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { outcomesAvailable } from "../agent-outcomes/available.ts";
import { conflict } from "../agent-outcomes/records.ts";
import { queryOne } from "../db/connection.ts";
import { requireUsageContext } from "../document-usage/access.ts";
import { command, type QuoteVersion } from "../document-usage/contracts.ts";
import {
  checkQuoteTerms,
  decodeFile,
  hash,
  unavailable,
} from "../document-usage/evidence.ts";
import { addRevision, supplierDocuments } from "../document-usage/store.ts";
import type { WorkspaceNetwork } from "../dual-workspace/protocol.ts";
import { maxFileBytes, sha256, uuid } from "../private-agent-room/protocol.ts";
import type { SignuDocApp } from "../signudoc-app.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  quoteAttachmentInput,
  readAttachedPdf,
} from "./chat-card/attachment.ts";
import { supportedWorkspaceMcpScopes } from "./grant-options.ts";
import { domainResult, reading } from "./result.ts";
import type { WorkspaceAuthorize } from "./types.ts";

const supply = "quotes:supply";
const revision = command.options[1].omit({ action: true, documentId: true });
const attachments = {
  file: revision.shape.file.optional(),
  attachment: quoteAttachmentInput.shape.file,
  attachmentFilename: revision.shape.file.shape.filename.optional(),
};
type Attachment = z.infer<typeof quoteAttachmentInput>["file"];
type RevisionFile = z.infer<typeof revision.shape.file>;
const oneFile = ({
  file,
  attachment,
  attachmentFilename,
}: {
  file?: RevisionFile;
  attachment?: Attachment;
  attachmentFilename?: string;
}) => Boolean(file) !== Boolean(attachment) && (!file || !attachmentFilename);
const submission = revision
  .omit({ file: true })
  .extend({
    ...attachments,
    sourceId: uuid,
    attachmentSha256: sha256.optional(),
    reviewDigest: sha256,
    confirm: z.literal(true),
  })
  .refine(
    (input) =>
      oneFile(input) &&
      (input.file
        ? !input.attachmentSha256
        : Boolean(input.attachmentSha256 && input.attachmentFilename)),
    "Supply one PDF. Use the prepared filename and SHA-256 for a chat attachment.",
  );
const scope = revision.pick({ expectedWorkspaceId: true, operationId: true });
// ChatGPT validates advertised patterns using a different regex engine.
// Preserve the Unicode reference policy on the server and expose a portable shape.
const sourceSelector = z
  .strictObject({
    sourceId: uuid.optional(),
    reference: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .refine(
        (value) => command.options[0].shape.reference.safeParse(value).success,
      )
      .optional(),
  })
  .refine(
    ({ sourceId, reference }) => Boolean(sourceId) !== Boolean(reference),
    "Choose either the exact source ID or the quote reference.",
  );
const candidate = revision
  .omit({ expectedVersion: true, file: true })
  .extend({
    ...attachments,
    source: sourceSelector,
  })
  .refine(oneFile, "Supply one PDF file or one chat attachment.");
type Actor = Awaited<ReturnType<WorkspaceAuthorize>>;
type Reviewed = Omit<z.infer<typeof revision>, "file"> & {
  sourceId: string;
  file: Pick<RevisionFile, "filename" | "sha256">;
};

async function supplierFile(
  input: z.infer<typeof candidate> | z.infer<typeof submission>,
  reference: string,
) {
  if (input.file) return input.file;
  const { bytes, filename } = await readAttachedPdf({
    reference,
    file: input.attachment,
  });
  if (bytes.length > maxFileBytes)
    throw conflict("Choose a supplier PDF of up to 2 MiB.");
  const file = revision.shape.file.safeParse({
    filename: input.attachmentFilename ?? filename,
    sha256: hash(bytes),
    contentBase64: bytes.toString("base64"),
  });
  if (!file.success)
    throw conflict("Enter a filename ending in .pdf for the attachment.");
  return file.data;
}

function reviewDigest(actor: Actor, input: Reviewed) {
  const { workspace, session } = actor.presence;
  return createHmac("sha256", actor.context.key.key)
    .update(
      canonicalJson([
        "signudoc/supplier-quote-review/v1",
        workspace.id,
        workspace.organizationId,
        workspace.walletId,
        session.row.id,
        input.expectedVersion,
        input.sourceId,
        input.operationId,
        input.terms,
        input.file.filename,
        input.file.sha256,
      ]),
    )
    .digest("hex");
}

const quoteProvenance = (version: number) =>
  version === 1 ? "buyer_attachment" : "supplier_revision";

export function registerSupplierQuoteTools(
  server: McpServer,
  authorize: WorkspaceAuthorize,
  app: SignuDocApp | null,
  network: WorkspaceNetwork,
) {
  if (!supportedWorkspaceMcpScopes(network, app).includes(supply)) return;
  const supplier = async (expectedWorkspaceId: string) => {
    if (!outcomesAvailable()) throw unavailable();
    const actor = await authorize(supply);
    requireUsageContext(
      actor.context,
      actor.presence.workspace.id,
      expectedWorkspaceId,
    );
    return actor;
  };

  server.registerTool(
    "prepare_supplier_quote_revision",
    {
      description:
        "Review a PDF revision for a quote assigned to this supplier workspace. Use the exact source ID or quote reference, one attached PDF or a PDF payload, the terms, and a new operation UUID saved for this revision. This read-only tool computes the attachment fingerprint and pins the current version before you ask the supplier to confirm submission.",
      annotations: reading,
      _meta: {
        ...oauthToolScopes(supply),
        "openai/fileParams": ["attachment"],
      },
      inputSchema: candidate,
    },
    (input) =>
      domainResult(async () => {
        const actor = await supplier(input.expectedWorkspaceId);
        const {
          context,
          presence: { workspace },
        } = actor;
        const { sourceId, reference } = input.source;
        const owned = await supplierDocuments(
          context.database,
          workspace,
          sourceId ?? null,
        );
        const matches = reference
          ? owned.filter(
              (doc) => doc.reference.toLowerCase() === reference.toLowerCase(),
            )
          : owned;
        if (matches.length > 1)
          throw conflict(
            "More than one quote uses that reference. Choose the exact source ID in Document use.",
          );
        const document = matches[0];
        const current = document?.versions.at(-1);
        if (!current || !document) throw unavailable();
        const file = await supplierFile(input, document.reference);
        if (document.versions.some((item) => item.sha256 === file.sha256))
          throw conflict(
            "These PDF bytes already belong to a saved quote version. Check the original revision operation if the submission was interrupted.",
          );
        const bytes = decodeFile(file);
        await checkQuoteTerms(bytes, document.reference, input.terms);
        const reviewed = {
          ...input,
          sourceId: document.id,
          expectedVersion: current.version,
          file,
        };
        return {
          status: "review_ready",
          expectedWorkspaceId: workspace.id,
          sourceId: document.id,
          expectedVersion: current.version,
          operationId: input.operationId,
          reference: document.reference,
          buyerName: document.buyerName,
          supplierName: document.supplierName,
          current: { ...current, provenance: quoteProvenance(current.version) },
          proposed: {
            filename: file.filename,
            sha256: file.sha256,
            terms: input.terms,
            provenance: "supplier_revision",
          },
          reviewDigest: reviewDigest(actor, reviewed),
          next: "Ask the supplier to confirm this exact PDF and terms. Submitting appends a quote revision without updating the purchase request or its signed review.",
        };
      }),
  );

  server.registerTool(
    "submit_supplier_quote_revision",
    {
      description:
        "After the supplier confirms the exact prepared PDF and terms, append that revision using the reviewed source ID, version and operation ID. For a chat attachment, supply the prepared filename and SHA-256 alongside the same attachment. After an interrupted call use check_supplier_quote_revision before retrying the same submission and operation ID.",
      annotations: { ...reading, readOnlyHint: false },
      _meta: {
        ...oauthToolScopes(supply),
        "openai/fileParams": ["attachment"],
      },
      inputSchema: submission,
    },
    (input) =>
      domainResult(async () => {
        const actor = await supplier(input.expectedWorkspaceId);
        const reviewedFile =
          input.file ??
          (input.attachmentFilename && input.attachmentSha256
            ? {
                filename: input.attachmentFilename,
                sha256: input.attachmentSha256,
              }
            : null);
        if (!reviewedFile)
          throw conflict("Use the prepared attachment filename and SHA-256.");
        const expected = reviewDigest(actor, { ...input, file: reviewedFile });
        if (
          !timingSafeEqual(
            Buffer.from(input.reviewDigest, "hex"),
            Buffer.from(expected, "hex"),
          )
        )
          throw conflict(
            "The quote revision differs from the reviewed inputs. Prepare it again before submitting.",
          );
        const {
          sourceId,
          expectedVersion,
          expectedWorkspaceId,
          operationId,
          terms,
        } = input;
        let file = input.file;
        if (!file) {
          const [source] = await supplierDocuments(
            actor.context.database,
            actor.presence.workspace,
            sourceId,
          );
          if (
            !source ||
            !source.versions.some(
              (version) => version.version === expectedVersion,
            )
          )
            throw unavailable();
          file = await supplierFile(input, source.reference);
          if (file.sha256 !== reviewedFile.sha256)
            throw conflict(
              "The attachment differs from the reviewed PDF. Prepare it again before submitting.",
            );
        }
        const document = await addRevision(
          actor.context.database,
          actor.presence.workspace,
          {
            action: "revise",
            documentId: sourceId,
            expectedVersion,
            expectedWorkspaceId,
            operationId,
            file,
            terms,
          },
        );
        const saved = document?.versions.find(
          (version) => version.version === expectedVersion + 1,
        );
        if (!saved || saved.sha256 !== file.sha256)
          throw conflict(
            "The revision could not be confirmed. Check the same operation before retrying.",
          );
        return {
          status: "recorded",
          sourceId,
          operationId,
          reference: document.reference,
          revision: { ...saved, provenance: "supplier_revision" },
        };
      }),
  );

  server.registerTool(
    "check_supplier_quote_revision",
    {
      description:
        "After a timeout, read back this supplier's exact source and operation before retrying. A revision for a different operation is not a match.",
      annotations: reading,
      _meta: oauthToolScopes(supply),
      inputSchema: scope.extend({ sourceId: uuid }),
    },
    ({ expectedWorkspaceId, sourceId, operationId }) =>
      domainResult(async () => {
        const {
          context,
          presence: { workspace },
        } = await supplier(expectedWorkspaceId);
        const row = await queryOne<{
          reference: string;
          revision: QuoteVersion | null;
        }>(
          context.database,
          `select s.reference, case when v.version is null then null else
      json_build_object('version',v.version,'filename',v.filename,'sha256',v.sha256,
        'byteLength',octet_length(v.contents),'terms',v.terms,'createdAt',v.created_at) end as revision
      from agent_quote_sources s join dual_workspaces w on w.id=s.supplier_id
        and w.wallet_id=s.supplier_wallet and w.organization_id=s.supplier_org and w.status='active'
      left join agent_quote_source_versions v on v.source_id=s.id and v.operation_id=$5
      where w.id=$1 and w.organization_id=$2 and w.wallet_id=$3 and s.id=$4`,
          [
            workspace.id,
            workspace.organizationId,
            workspace.walletId,
            sourceId,
            operationId,
          ],
        );
        if (!row) throw unavailable();
        return {
          status: row.revision ? "recorded" : "not_seen",
          sourceId,
          operationId,
          reference: row.reference,
          revision: row.revision && {
            ...row.revision,
            provenance: "supplier_revision",
          },
          ...(row.revision
            ? {}
            : {
                next: "No saved revision is visible for this operation. An interrupted request may still be in flight. Reuse the same operation ID and reviewed inputs if retrying.",
              }),
        };
      }),
  );
}
