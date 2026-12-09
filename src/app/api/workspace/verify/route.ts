import { confirmEmail } from "@/lib/dual-workspace/flow";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// Step two: the code from Dual's confirmation email. For a new sign-up
// that agreed to creation, "Verify and create workspace" also creates the
// organization once, switches into it and reads it back.

export const maxDuration = 60;

export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "dual_workspace_verify",
    limits: ({ token }) => [
      {
        category: "verify-ip",
        key: [clientAddress(request)],
        limit: 30,
        windowMs: 15 * 60 * 1000,
      },
      {
        category: "verify-session",
        key: [sessionKey(token)],
        limit: 10,
        windowMs: 15 * 60 * 1000,
      },
    ],
    run: ({ body, context, token }) =>
      confirmEmail(context, token, {
        code: body.code,
        // Only a new sign-up that agreed to creation has this button.
        createWorkspace: body.createWorkspace,
      }),
  });
}
