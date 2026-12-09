import { chooseWorkspace } from "@/lib/dual-workspace/flow";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// A signed-in teammate of more than one workspace here picks one:
// {"choice": <its place in the list offered>}. Only a workspace this
// session was offered, and Dual is asked again before it is opened.

export const maxDuration = 60;

export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "dual_workspace_choose",
    limits: ({ token }) => [
      {
        category: "choose-ip",
        key: [clientAddress(request)],
        limit: 30,
        windowMs: 15 * 60 * 1000,
      },
      {
        category: "choose-session",
        key: [sessionKey(token)],
        limit: 10,
        windowMs: 15 * 60 * 1000,
      },
    ],
    run: ({ body, context, token }) =>
      chooseWorkspace(context, token, { choice: body.choice }),
  });
}
