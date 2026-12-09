import { mutationRoute } from "@/lib/dual-workspace/routes";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { CODE_LIMITS } from "@/lib/managed-provider/http";
import {
  approveInvitation,
  declineInvitation,
  previewInvitation,
} from "@/lib/managed-provider/relations";

/**
 * A client workspace's owner, signed in to their own workspace, checks a
 * provider's connection code, then approves exactly the access they choose
 * or declines it. Teammates cannot approve.
 */
export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "managed_provider_connect",
    limits: CODE_LIMITS,
    run: async ({ body, context, token }) => {
      switch (body.action) {
        case "preview":
          return {
            body: {
              preview: await previewInvitation(context, token, body.code),
            },
          };
        case "approve":
          return { body: await approveInvitation(context, token, body) };
        case "decline":
          await declineInvitation(context, token, body.code);
          return { body: { declined: true } };
        default:
          throw new WorkspaceError("invalid_request", "Unknown action.", 400);
      }
    },
  });
}
