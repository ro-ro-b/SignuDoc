import { signIn } from "@/lib/dual-workspace/flow";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// Returning senders: the code from Dual's email. Signs in to Dual, finds the
// account's own workspace by its Dual id (never by email), switches into
// its organization and reads it back. A new sign-up that confirms its
// address this way sends createWorkspace on its "Verify and create
// workspace" click (see confirmEmail).

export const maxDuration = 60;

export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "dual_workspace_sign_in",
    limits: ({ token }) => [
      {
        category: "sign-in-ip",
        key: [clientAddress(request)],
        limit: 30,
        windowMs: 15 * 60 * 1000,
      },
      {
        category: "sign-in-session",
        key: [sessionKey(token)],
        limit: 8,
        windowMs: 15 * 60 * 1000,
      },
    ],
    run: ({ body, context, token }) =>
      signIn(context, token, {
        code: body.code,
        createWorkspace: body.createWorkspace,
      }),
  });
}
