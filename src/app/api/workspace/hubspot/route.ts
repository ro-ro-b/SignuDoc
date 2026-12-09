import { z } from "zod";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { recordId } from "@/lib/hubspot/client";
import {
  configured,
  createLinkedDraft,
  overview,
  review,
  writeback,
} from "@/lib/hubspot/deals";
export const maxDuration = 60;
const selection = {
  deal: recordId,
  contact: recordId,
  template: z.string().min(1).max(100),
};
const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("review"), ...selection }).strict(),
  z
    .object({
      action: z.literal("draft"),
      ...selection,
      digest: z.string().regex(/^[0-9a-f]{64}$/),
      confirm: z.literal(true),
    })
    .strict(),
  z
    .object({
      action: z.literal("writeback"),
      deal: recordId,
      confirm: z.literal(true),
    })
    .strict(),
]);
export function GET(request: Request) {
  return tenantOwnerRead(request, {
    category: "workspace_hubspot_view",
    run: async ({ context, presence }) =>
      overview(context, presence, configured(presence.workspace.id)),
  });
}
export function POST(request: Request) {
  return tenantWrite(request, {
    category: "workspace_hubspot_deal",
    run: async ({ context, presence, body }) => {
      const parsed = action.safeParse(body);
      if (!parsed.success)
        throw new TenantError(
          "invalid_request",
          "Select a deal, associated contact and template, then confirm the action.",
          400,
        );
      const crm = configured(presence.workspace.id);
      if (!crm)
        throw new TenantError(
          "not_found",
          "This connection is unavailable.",
          404,
        );
      const input = parsed.data;
      if (input.action === "writeback")
        return writeback(context, presence, input.deal, crm);
      const selected = {
        deal: input.deal,
        contact: input.contact,
        template: input.template,
      };
      if (input.action === "review")
        return { review: await review(context, presence, selected, crm) };
      return {
        envelope: await createLinkedDraft(
          context,
          presence,
          selected,
          input.digest,
          crm,
        ),
      };
    },
  });
}
