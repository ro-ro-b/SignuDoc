import { senderPresence } from "@/lib/dual-tenant/authority";
import {
  advanceBulkSendBatch,
  cancelBulkSendBatch,
  readBulkSendBatch,
  readMainnetBulkReview,
} from "@/lib/dual-tenant/bulk-send";
import { tenantRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";

export const maxDuration = 300;
type RouteContext = { params: Promise<{ id: string }> };

/** Owner-entry authorization, or dispatch of one row after fresh readback. */
export async function POST(request: Request, route: RouteContext) {
  const { id } = await route.params;
  return tenantWrite(request, {
    category: "dual_bulk_advance",
    // Up to ten local preparations, ten read-only fee reviews and ten sends.
    limits: { write: 36 },
    run: async ({ body, context, presence }) => {
      if (body.action === "review_fees") {
        if (!["authorize", "send", "cancel"].includes(String(body.operation))) {
          throw new TenantError(
            "invalid_request",
            "Choose the batch operation to review.",
            400,
          );
        }
        return {
          feeReview: await readMainnetBulkReview(
            context,
            presence,
            id,
            body.operation as "authorize" | "send" | "cancel",
          ),
        };
      }
      const consent = {
        confirm: body.confirm,
        digest: body.mainnetReviewSha256,
      };
      if (body.action === "cancel") {
        return {
          batch: await cancelBulkSendBatch(
            context,
            presence,
            id,
            body.confirm,
            consent,
          ),
        };
      }
      if (
        body.action !== "authorize" &&
        body.action !== "send" &&
        body.action !== "prepare"
      ) {
        throw new TenantError(
          "invalid_request",
          "Choose whether to authorize, prepare or send the next agreement, or cancel the untouched batch.",
          400,
        );
      }
      return {
        batch: await advanceBulkSendBatch(
          context,
          presence,
          id,
          body.action,
          consent,
        ),
      };
    },
  });
}

export async function GET(request: Request, route: RouteContext) {
  const { id } = await route.params;
  return tenantRead(request, {
    category: "dual_bulk_inspect",
    run: async ({ context, presence }) => {
      if (presence.role !== "owner") {
        throw new TenantError(
          "forbidden",
          "Only the workspace owner inspects batch dispatch.",
          403,
        );
      }
      const owner = await senderPresence(context, presence.session.token);
      return { batch: await readBulkSendBatch(context, owner, id) };
    },
  });
}
