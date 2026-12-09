import { z } from "zod";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { proveSender } from "@/lib/dual-tenant/authority";
import { reviewWorkspaceOperation } from "@/lib/dual-tenant/workspace-operation-review";
import { destinationDigest } from "@/lib/verified-events/transport";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";
import {
  manageSubscription,
  registry,
  subscriptionViews,
} from "@/lib/verified-events/subscriptions";
import { deliveryHistory, replay, scan } from "@/lib/verified-events/outbox";

export const maxDuration = 60;
const uuid = z.string().uuid(),
  confirmed = z.literal(true),
  mainnetReviewSha256 = z.string().regex(/^[a-f0-9]{64}$/).optional();
const action = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("authorize"),
      id: uuid,
      destination: z.string().max(48),
      confirm: confirmed,
      mainnetReviewSha256,
    })
    .strict(),
  z
    .object({ action: z.literal("revoke"), id: uuid, confirm: confirmed, mainnetReviewSha256 })
    .strict(),
  z.object({ action: z.literal("scan"), confirm: confirmed }).strict(),
  z
    .object({
      action: z.literal("replay"),
      id: uuid,
      subscription: uuid,
      confirm: confirmed,
    })
    .strict(),
]);
export function GET(request: Request) {
  return tenantOwnerRead(request, {
    category: "verified_event_view",
    run: async ({ context, presence }) => {
      let registered: ReturnType<typeof registry> = [];
      let registryProblem: string | null = null;
      try {
        registered = registry();
      } catch {
        registryProblem =
          "The destination registry is unavailable. You can still revoke subscriptions.";
      }
      const [subscriptions, deliveries] = await Promise.all([
        subscriptionViews(context, presence, registered),
        deliveryHistory(context, presence),
      ]);
      return {
        registryProblem,
        destinations: registered.map((d) => ({
          id: d.id,
          label: d.label,
          url: d.url,
        })),
        subscriptions,
        deliveries,
      };
    },
  });
}
export function POST(request: Request) {
  return tenantWrite(request, {
    category: "verified_event_change",
    run: async ({ context, presence, body }) => {
      let operationContext = context;
      const parsed = action.safeParse(body);
      if (!parsed.success)
        throw new TenantError(
          "invalid_request",
          "Confirm a supported completion webhook action.",
          400,
        );
      const input = parsed.data,
        registered = input.action === "revoke" ? [] : registry();
      if ((input.action === "authorize" || input.action === "revoke") &&
          workspaceNetwork(context.transport.bases) === "mainnet") {
        const target = input.action === "authorize"
          ? registered.find((entry) => entry.id === input.destination)
          : undefined;
        if (input.action === "authorize" && !target)
          throw new TenantError("invalid_request", "Choose a registered destination.", 400);
        const intent = target ? { subscriptionId: input.id, destinationDigest: destinationDigest(target) } : { subscriptionId: input.id };
        const reviewed = await reviewWorkspaceOperation(context, presence, `verified-events:${input.action}`, intent,
          input.mainnetReviewSha256,
          target
            ? `Authorize completion events to ${target.url}. Recording this subscription incurs Mainnet network fees.`
            : "Revoke this completion-event subscription. Recording the revocation incurs Mainnet network fees.");
        if ("mainnetReview" in reviewed) return reviewed;
        operationContext = reviewed.context;
      }
      if (input.action === "scan") {
        await proveSender(context, presence);
        await scan(context, presence.workspace.id, registered);
        return { checked: true };
      }
      if (input.action === "replay")
        return {
          outcome: await replay(
            context,
            presence,
            input.id,
            input.subscription,
            registered,
          ),
        };
      await manageSubscription(operationContext, presence, input, registered);
      return { id: input.id };
    },
  });
}
