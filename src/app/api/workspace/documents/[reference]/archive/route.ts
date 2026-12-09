import {
  issuedDocumentArchiveIdentity,
  issuedDocumentFile,
} from "@/lib/demo-statement/journal";
import { DOCUMENT_REFERENCE } from "@/lib/demo-statement/policy";
import { requireSandboxDocumentWorkspace } from "@/lib/demo-statement/service";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { retainedPdfRoutes } from "@/lib/retained-pdf-http";

export const maxDuration = 120;

type Route = { params: Promise<{ reference: string }> };
function routes(reference: string) {
  return retainedPdfRoutes(
    "issued_pdf_archive",
    async (context, presence) => {
      const workspaceId = requireSandboxDocumentWorkspace(context, presence);
      const row = DOCUMENT_REFERENCE.test(reference)
        ? await issuedDocumentArchiveIdentity(
            context.database,
            workspaceId,
            reference,
          )
        : null;
      if (!row)
        throw new TenantError(
          "not_found",
          "This issued file was not found.",
          404,
        );
      return {
        identity: {
          product: "issued-pdf",
          resourceId: reference,
          workspaceId,
          organizationId: presence.workspace.organizationId,
          sha256: row.sha256,
        },
        originalLength: row.size,
        filename: reference + ".pdf",
        ...(!row.issuer_held && {
          readOriginal: async () => {
            const file = await issuedDocumentFile(
              context.database,
              workspaceId,
              reference,
            );
            if (!file?.pdf_bytes)
              throw new TenantError(
                "not_found",
                "The original PDF is unavailable.",
                404,
              );
            return file.pdf_bytes;
          },
        }),
      };
    },
    true,
  );
}
export async function GET(request: Request, route: Route) {
  return routes((await route.params).reference).get(request);
}
export async function POST(request: Request, route: Route) {
  return routes((await route.params).reference).post(request);
}
