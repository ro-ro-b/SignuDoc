import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { joinWithInvitation } from "@/lib/dual-workspace/members";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// Join, on the person's own click: {"link": "<the link from Dual's
// invitation email>", "confirm": true}. The link is checked against this
// site's workspaces before Dual sees it, sent to Dual once, and never kept,
// logged or put in an address. On success the browser is signed in to the
// same workspace as a member.

// The acceptance, then the account, the organization and the role.
export const maxDuration = 30;

export async function POST(request: Request) {
  return mutationRoute(request, {
    botCheck: true,
    category: "dual_workspace_join",
    limits: ({ token }) => [
      {
        category: "join-ip",
        key: [clientAddress(request)],
        limit: 10,
        windowMs: 60 * 60 * 1000,
      },
      {
        category: "join-session",
        key: [sessionKey(token)],
        limit: 5,
        windowMs: 60 * 60 * 1000,
      },
    ],
    run: ({ body, context, token }) =>
      joinWithInvitation(context, token, {
        confirm: body.confirm,
        link: body.link,
      }),
  });
}
