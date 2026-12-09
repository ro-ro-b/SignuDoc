import {
  checkOrganization,
  createOrganization,
} from "@/lib/dual-workspace/flow";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// Step three, on the person's say-so: {"action": "create", "confirm": true,
// "organizationName": ...} creates their organization (once), switches into
// it and reads it back. {"action": "check"} settles a creation whose answer
// was lost, by reading only.

// Memberships, the creation, the switch and three read-backs.
export const maxDuration = 60;

export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "dual_workspace_organization",
    limits: ({ token }) => [
      {
        category: "organization-ip",
        key: [clientAddress(request)],
        limit: 30,
        windowMs: 60 * 60 * 1000,
      },
      {
        category: "organization-session",
        key: [sessionKey(token)],
        limit: 12,
        windowMs: 60 * 60 * 1000,
      },
    ],
    run: ({ body, context, token }) => {
      if (body.action === "check") {
        return checkOrganization(context, token);
      }

      if (body.action === "create") {
        return createOrganization(context, token, {
          confirm: body.confirm,
          organizationName: body.organizationName,
        });
      }

      throw new WorkspaceError("invalid_request", "Unknown action.", 400);
    },
  });
}
