import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { mutationRoute, readRoute } from "@/lib/dual-workspace/routes";
import { inviteTeammate, readTeam } from "@/lib/dual-workspace/team";

// The owner's team. GET: the organization's members as Dual lists them,
// and the invitations sent from here. POST {"email", "consent": true}:
// invites one teammate with the member role; Dual emails the link. Only
// the workspace's owner, for the session's own organization.

export const maxDuration = 30;

export async function GET(request: Request) {
  return readRoute(request, {
    category: "dual_workspace_team",
    limits: ({ token }) => [
      {
        category: "team-ip",
        key: [clientAddress(request)],
        limit: 60,
        windowMs: 60 * 1000,
      },
      {
        category: "team-session",
        key: [sessionKey(token)],
        limit: 30,
        windowMs: 60 * 1000,
      },
    ],
    run: async ({ context, token }) => ({
      body: { team: await readTeam(context, token) },
    }),
  });
}

export async function POST(request: Request) {
  return mutationRoute(request, {
    botCheck: true,
    category: "dual_workspace_invite",
    limits: ({ body, token }) => [
      {
        category: "invite-ip",
        key: [clientAddress(request)],
        limit: 20,
        windowMs: 60 * 60 * 1000,
      },
      {
        category: "invite-session",
        key: [sessionKey(token)],
        limit: 10,
        windowMs: 60 * 60 * 1000,
      },
      {
        category: "invite-email",
        key: [
          typeof body.email === "string" ? body.email.trim().toLowerCase() : "",
        ],
        limit: 3,
        windowMs: 60 * 60 * 1000,
      },
    ],
    run: async ({ body, context, token }) => ({
      body: {
        result: await inviteTeammate(context, token, {
          consent: body.consent,
          email: body.email,
          role: body.role,
        }),
      },
    }),
  });
}
