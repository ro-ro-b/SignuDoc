import { createHash } from "node:crypto";
import { NextResponse } from "next/server";

import { createDownloadResponse } from "@/lib/download-response";
import {
  DownloadAccessError,
  getWorkspaceEnvelopeDownload,
  getWorkspaceVerificationBundleDownload,
} from "@/lib/downloads";
import { downloadPriorSignatures } from "@/lib/dual-tenant/correction";
import { tenantRead } from "@/lib/dual-tenant/http";
import { tenantHolderReceiptDocument } from "@/lib/dual-tenant/publish";

// The finished files of one of the workspace's agreements: the sealed PDF
// (?file=signed) or its certificate (?file=evidence). The same release gate
// as every download applies: nothing is handed out before Dual confirms the
// completion.

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, routeContext: RouteContext) {
  const { id } = await routeContext.params;
  const file = new URL(request.url).searchParams.get("file");

  return tenantRead(request, {
    category: "dual_tenant_download",
    run: async ({ context, presence }) => {
      if (file === "holder-receipt" || file === "receipt-fingerprint") {
        const receipt = await tenantHolderReceiptDocument(
          context.database,
          presence.workspace.id,
          id,
        );
        if (!receipt) {
          return NextResponse.json(
            { error: "The holder receipt is not available for this agreement." },
            { headers: { "cache-control": "private, no-store" }, status: 404 },
          );
        }
        if (file === "receipt-fingerprint") {
          const digest = createHash("sha256").update(receipt).digest("hex");
          return new Response(digest + "\n", { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store" } });
        }
        return new Response(receipt, {
          headers: {
            "cache-control": "private, no-store",
            "content-disposition": `attachment; filename="signudoc-holder-receipt-${id}.json"`,
            "content-type": "application/json; charset=utf-8",
            "x-content-type-options": "nosniff",
          },
        });
      }
      if (file === "original-signatures") {
        const evidence = await downloadPriorSignatures(context, presence, id);
        return NextResponse.json(evidence, {
          headers: {
            "cache-control": "private, no-store",
            "content-disposition": `attachment; filename="${evidence.businessRef}-original-signatures.json"`,
            "x-content-type-options": "nosniff",
          },
        });
      }
      if (file !== "signed" && file !== "evidence" && file !== "verification-bundle") {
        return NextResponse.json(
          { error: "Ask for file=signed, file=evidence, file=holder-receipt, or file=verification-bundle." },
          { headers: { "cache-control": "private, no-store" }, status: 400 },
        );
      }

      try {
        return await createDownloadResponse(
          file === "verification-bundle"
            ? await getWorkspaceVerificationBundleDownload(presence.workspace.id, id, context.database)
            : await getWorkspaceEnvelopeDownload(presence.workspace.id, id, file, {
                database: context.database,
              }),
          { storageService: context.storage() },
        );
      } catch (error) {
        if (error instanceof DownloadAccessError) {
          return NextResponse.json(
            { error: error.message },
            {
              headers: { "cache-control": "private, no-store" },
              status: error.statusCode,
            },
          );
        }

        throw error;
      }
    },
  });
}
