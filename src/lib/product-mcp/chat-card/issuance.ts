import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DOCUMENT_TYPES } from "../../demo-statement/policy.ts";
import { documentRegistration } from "../../demo-statement/service.ts";
import type { WorkspaceAuthorize } from "../types.ts";
import { domainResult, reading } from "../result.ts";
import { cardUri } from "./register.ts";

export function registerIssuancePreview(
  server: McpServer,
  authorize: WorkspaceAuthorize,
) {
  server.registerTool(
    "prepare_document_issuance",
    {
      title: "Prepare a file for issuance",
      description:
        "Open a Sandbox issuance preview in the owner's workspace. Choose the original PDF, PNG or JPEG in the card, review the issuer and purpose, then explicitly confirm to issue it. Purposes include student transcripts, artwork approvals, rental condition records, construction inspections, image licences, insurance claims, product recalls and art certificates. Opening the preview is read-only.",
      inputSchema: z.strictObject({
        documentType: z.enum(DOCUMENT_TYPES).default("other"),
      }),
      annotations: reading,
      _meta: { ui: { resourceUri: cardUri }, "openai/outputTemplate": cardUri },
    },
    ({ documentType }) =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:read");
        const issuer = documentRegistration(context, presence);
        return {
          card: {
            app: "issuance",
            workspace: presence.workspace.organizationName,
            title: "Issue a document or image",
            status: issuer ? "Preview" : "Sandbox owner workspace required",
            facts: issuer
              ? [{ label: "Issuer", value: issuer.name }]
              : [],
            notice: issuer
              ? "Choose the original file and its purpose. Images, student transcripts and files larger than 2 MiB stay on your device. For other PDFs, download the issued copy with its embedded reference. The maximum file size is 20 MiB."
              : "Connect your Sandbox workspace as its owner to issue files.",
            links: [],
            ...(issuer && {
              issuance: {
                workspaceId: presence.workspace.id,
                documentType,
                types: DOCUMENT_TYPES,
              },
            }),
          },
        };
      }),
  );
}
