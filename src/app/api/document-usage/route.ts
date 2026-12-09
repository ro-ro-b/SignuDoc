import { proveOutcomeOwner } from "@/lib/agent-outcomes/dual";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import {
  requireUsageContext,
  usageAvailable,
} from "@/lib/document-usage/access";
import { command } from "@/lib/document-usage/contracts";
import {
  addRevision,
  buyerOverview,
  documentUses,
  linkOriginal,
  supplierDocuments,
} from "@/lib/document-usage/store";
import { maxFileBytes, sha256, uuid } from "@/lib/private-agent-room/protocol";

export const dynamic = "force-dynamic";
export function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  const digest = query.get("sha256");
  if (!usageAvailable(digest !== null))
    return new Response(null, { status: 404 });
  return tenantOwnerRead(request, {
    category: "document_usage_read",
    async run({ context, presence: { workspace } }) {
      requireUsageContext(
        context,
        workspace.id,
        query.get("expectedWorkspaceId"),
      );
      const requestId = query.get("requestId");
      if (digest !== null) {
        if (requestId !== null || !sha256.safeParse(digest).success)
          throw new TenantError(
            "invalid_request",
            "Choose an exact document fingerprint.",
            400,
          );
        return {
          uses: await documentUses(context.database, workspace, digest),
        };
      }
      if (requestId === null)
        return {
          documents: await supplierDocuments(context.database, workspace),
        };
      if (!uuid.safeParse(requestId).success)
        throw new TenantError(
          "invalid_request",
          "Choose a purchase request.",
          400,
        );
      return buyerOverview(context.database, workspace, requestId);
    },
  });
}
export function POST(request: Request) {
  if (!usageAvailable()) return new Response(null, { status: 404 });
  return tenantWrite(request, {
    category: "document_usage_write",
    maxBodyBytes: 4 * Math.ceil(maxFileBytes / 3) + 8192,
    async run({ context, presence, body }) {
      const parsed = command.safeParse(body);
      if (!parsed.success)
        throw new TenantError(
          "invalid_request",
          "Check the quote reference, delivery date, amount, workspace and PDF (up to 2 MiB).",
          400,
        );
      const cmd = parsed.data;
      requireUsageContext(
        context,
        presence.workspace.id,
        cmd.expectedWorkspaceId,
      );
      await proveOutcomeOwner(context, presence);
      const document =
        cmd.action === "link"
          ? await linkOriginal(context.database, presence.workspace, cmd)
          : await addRevision(context.database, presence.workspace, cmd);
      return { document };
    },
  });
}
