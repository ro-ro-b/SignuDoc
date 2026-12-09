import { z } from "zod";
import {
  changeDocumentStatus,
  readWorkspaceDocumentStatus,
} from "@/lib/demo-statement/document-status";
import { DOCUMENT_REFERENCE } from "@/lib/demo-statement/policy";
import { withTenantWorkDeadline } from "@/lib/dual-tenant/context";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { NO_STORE } from "@/lib/dual-workspace/http";

export const maxDuration = 60;
type Route = { params: Promise<{ reference: string }> };
const transition = z.discriminatedUnion("action", [
  z.strictObject({
    requestId: z.uuidv4(),
    action: z.literal("replace"),
    replacementReference: z.string().regex(DOCUMENT_REFERENCE),
  }),
  z.strictObject({ requestId: z.uuidv4(), action: z.literal("withdraw") }),
]);

export function GET(request: Request, { params }: Route) {
  return tenantOwnerRead(request, {
    category: "document_status_read",
    run: async ({ context, presence }) => {
      const { reference } = await params;
      return readWorkspaceDocumentStatus(context, presence, reference);
    },
  });
}

export function POST(request: Request, { params }: Route) {
  return tenantWrite(request, {
    category: "document_status_change",
    run: async ({ context, presence, body }) => {
      const { reference } = await params;
      const parsed = transition.safeParse(body);
      if (!DOCUMENT_REFERENCE.test(reference) || !parsed.success)
        throw new TenantError(
          "invalid_request",
          "Choose a valid document and status change.",
          400,
        );
      const result = await changeDocumentStatus(
        withTenantWorkDeadline(context, context.now() + 47_000),
        presence,
        { ...parsed.data, reference },
      );
      return Response.json(result, {
        status: result.status === "completed" ? 200 : 202,
        headers: NO_STORE,
      });
    },
  });
}
