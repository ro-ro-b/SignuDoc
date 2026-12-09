import { createHash } from "node:crypto";
import { z } from "zod";
import { verifyStatement } from "../../public/verify/statement/engine.mjs";
import { issuerDocumentTypes } from "../../public/verify/statement/receipt.mjs";
import { extname } from "node:path";
import { ISSUANCE_MAX_FILE_BYTES } from "../../public/verify/statement/file-limits.mjs";
import { detectIssuanceFileType } from "../../public/verify/statement/file-type.mjs";
import { fileBytes } from "./verify.mjs";

const pdf = z
  .string()
  .min(1)
  .max(255)
  .describe("A PDF filename in SIGNUDOC_DOCUMENT_DIR.");
const reading = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
  idempotentHint: true,
};
const localIssuanceInput = z.strictObject({
  pdf,
  documentType: z.enum(issuerDocumentTypes).optional(),
  requestId: z.uuidv4(),
  privateTitle: z.string().trim().min(1).max(120).optional(),
});

const proofFile = {
  filename: z.string().min(1).max(255).optional()
    .describe("Original PDF, PNG or JPEG filename in SIGNUDOC_DOCUMENT_DIR."),
  pdf: pdf.optional().describe("Legacy PDF filename. Provide either filename or pdf."),
};
const oneFile = (input) => Boolean(input.filename) !== Boolean(input.pdf);
const fileMessage = "Provide one filename or the legacy pdf parameter.";
const types = new Map([
  [".pdf", "application/pdf"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
]);

async function readProofFile(root, name) {
  const extension = extname(name).toLowerCase();
  const type = types.get(extension);
  if (!type) throw Error("Choose a PDF, PNG or JPEG.");
  const bytes = await fileBytes(root, name, extension, ISSUANCE_MAX_FILE_BYTES);
  if (detectIssuanceFileType(bytes) !== type)
    throw Error("The file contents do not match its extension.");
  return { bytes, type };
}

export function registerLocalDocumentTools(server, remote, root) {
  server.registerTool(
    "verify_local_issued_document",
    {
      description:
        "Check a locally selected PDF, PNG or JPEG against its signed receipt and Dual Sandbox issuance. For an issuer-held original, set expectedReference to the SDOC reference in the issuer’s verifier URL. Report file match, issuerIdentity and documentStatus separately. Only the reference is sent to look up the issuance. No account is required.",
      inputSchema: z.strictObject({
        ...proofFile,
        expectedReference: z
          .string()
          .regex(/^(SDOC|WCD)-[A-F0-9]{20}$/)
          .optional(),
      }).refine(oneFile, fileMessage),
      annotations: reading,
    },
    async ({ filename, pdf, expectedReference }) => {
      const name = filename ?? pdf;
      const { bytes, type } = await readProofFile(root, name);
      const outcome = await verifyStatement(
        new File([bytes], name, { type }),
        fetch,
        { expectedReference },
      );
      return {
        structuredContent: outcome,
        content: [{ type: "text", text: JSON.stringify(outcome) }],
      };
    },
  );
  server.registerTool(
    "issue_local_document",
    {
      description:
        "Issue a PDF from the selected document folder. This sends the file to your configured SignuDoc issuer. The owner must have granted documents:issue. The optional document type defaults to Other. Keep the same requestId on retries.",
      inputSchema: localIssuanceInput,
      annotations: { ...reading, readOnlyHint: false },
    },
    async ({ pdf, documentType, requestId, privateTitle }) => {
      const bytes = await fileBytes(root, pdf, ".pdf", 2 * 1024 * 1024);
      return remote.callTool(
        {
          name: "issue_document",
          arguments: {
            requestId,
            ...(privateTitle ? { privateTitle } : {}),
            ...(documentType ? { documentType } : {}),
            pdfBase64: bytes.toString("base64"),
          },
        },
        undefined,
        { timeout: 120000 },
      );
    },
  );
  server.registerTool(
    "issue_local_document_proof",
    {
      description:
        "Issue a proof for an original PDF, PNG or JPEG in the selected document folder. This sends the SHA-256 of its exact bytes to SignuDoc. The owner must have granted documents:issue. Keep the original file and share it with the returned verifier URL. Reuse the same requestId on retries.",
      inputSchema: localIssuanceInput.extend(proofFile).refine(oneFile, fileMessage),
      annotations: { ...reading, readOnlyHint: false },
    },
    async ({ filename, pdf, ...submission }) => {
      const { bytes } = await readProofFile(root, filename ?? pdf);
      return remote.callTool(
        {
          name: "issue_document_proof",
          arguments: {
            ...submission,
            fileSha256: createHash("sha256").update(bytes).digest("hex"),
          },
        },
        undefined,
        { timeout: 120000 },
      );
    },
  );
}
