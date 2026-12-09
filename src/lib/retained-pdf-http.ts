import {
  detectIssuanceFileType,
  issuanceFileExtensions,
} from "../../public/verify/statement/file-type.mjs";
import {
  tenantOwnerRead,
  tenantUpload,
  tenantWrite,
} from "./dual-tenant/http.ts";
import type { TenantContext } from "./dual-tenant/context.ts";
import type { SenderPresence } from "./dual-tenant/authority.ts";
import { TenantError } from "./dual-tenant/protocol.ts";
import { NO_STORE } from "./dual-workspace/http.ts";
import { buildContentDisposition } from "./services/storage.ts";
import {
  archiveRetainedPdf,
  MAX_RETAINED_PDF_BYTES,
  readRetainedPdfArchive,
  readRetainedPdfArchiveByteLength,
  recoverRetainedPdf,
  type RetainedPdfRecord,
} from "./retained-pdf-archive/service.ts";

type Identity = Omit<RetainedPdfRecord, "byteLength">;
export type RetainedSource = {
  identity: Identity;
  originalLength: number | null;
  filename: string;
  readOriginal?: () => Promise<Uint8Array>;
};
type SourceLookup = (
  context: TenantContext,
  presence: SenderPresence,
) => Promise<RetainedSource>;
const missing = (fileLabel: string) =>
  new TenantError("not_ready", `Choose the issued ${fileLabel} to archive it.`);
const unavailable = () =>
  new Response(null, { status: 404, headers: NO_STORE });

export function retainedPdfRoutes(
  category: string,
  lookup: SourceLookup,
  allowUpload = false,
) {
  async function load(context: TenantContext, presence: SenderPresence) {
    const source = await lookup(context, presence);
    const savedLength = await readRetainedPdfArchiveByteLength(
      context,
      presence,
      source.identity,
    );
    const fileLabel = source.identity.product === "issued-pdf" ? "file" : "PDF";
    return { source, savedLength, fileLabel };
  }
  return {
    get(request: Request) {
      if (process.env.DUAL_WORKSPACE_NETWORK !== "sandbox")
        return unavailable();
      return tenantOwnerRead(request, {
        category: category + "_read",
        run: async ({ context, presence }) => {
          const { source, savedLength } = await load(context, presence);
          const byteLength = savedLength ?? source.originalLength;
          const archive =
            byteLength === null
              ? {
                  network: "sandbox",
                  state: "available",
                  sha256: source.identity.sha256,
                  byteLength: null,
                  copies: {
                    gcs: { state: "waiting" },
                    ipfs: { state: "waiting" },
                  },
                }
              : await readRetainedPdfArchive(context, presence, {
                  ...source.identity,
                  byteLength,
                });
          return { archive };
        },
      });
    },
    post(request: Request) {
      if (process.env.DUAL_WORKSPACE_NETWORK !== "sandbox")
        return unavailable();
      if (
        allowUpload &&
        request.headers.get("content-type")?.startsWith("multipart/form-data")
      ) {
        return tenantUpload(request, {
          category: category + "_upload",
          run: async ({ context, presence, form }) => {
            const { source, savedLength, fileLabel } = await load(
              context,
              presence,
            );
            const file = form.get("file");
            if (source.readOriginal || !(file instanceof File) || !file.size)
              throw missing(fileLabel);
            if (file.size > MAX_RETAINED_PDF_BYTES)
              throw new TenantError(
                "invalid_request",
                `This ${fileLabel} exceeds the archive size limit.`,
                413,
              );
            const record = {
              ...source.identity,
              byteLength: savedLength ?? file.size,
            };
            return {
              archive: await archiveRetainedPdf(
                context,
                presence,
                record,
                new Uint8Array(await file.arrayBuffer()),
              ),
            };
          },
        });
      }
      return tenantWrite(request, {
        category: category + "_action",
        run: async ({ context, presence, body }) => {
          const { source, savedLength, fileLabel } = await load(
            context,
            presence,
          );
          const byteLength = savedLength ?? source.originalLength;
          if (byteLength === null) throw missing(fileLabel);
          const record = { ...source.identity, byteLength };
          if (body.action === "archive") {
            const bytes =
              savedLength === null ? await source.readOriginal?.() : undefined;
            return {
              archive: await archiveRetainedPdf(
                context,
                presence,
                record,
                bytes,
              ),
            };
          }
          if (
            body.action !== "recover" ||
            (body.provider !== "gcs" && body.provider !== "ipfs")
          )
            throw new TenantError(
              "invalid_request",
              "Choose a recovery copy.",
              400,
            );
          const bytes = await recoverRetainedPdf(
            context,
            presence,
            record,
            body.provider,
          );
          const issued = record.product === "issued-pdf";
          const contentType = issued
            ? detectIssuanceFileType(bytes)
            : "application/pdf";
          if (!contentType)
            throw new TenantError(
              "not_ready",
              "The recovered file type is unavailable.",
            );
          const filename = issued
            ? record.resourceId + issuanceFileExtensions[contentType]
            : source.filename;
          return new Response(Uint8Array.from(bytes), {
            headers: {
              ...NO_STORE,
              "content-type": contentType,
              "x-content-type-options": "nosniff",
              "content-disposition": buildContentDisposition(filename),
              "x-signudoc-file-sha256": record.sha256,
              "x-signudoc-recovery-provider": body.provider,
            },
          });
        },
      });
    },
  };
}
