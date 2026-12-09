import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import {
  chooseWorkspaceRetention,
  readWorkspaceRetention,
} from "@/lib/dual-workspace/retention";
import { mutationRoute, readRoute } from "@/lib/dual-workspace/routes";

// The workspace's document retention. GET: the period in force and the
// periods offered. POST {"periodDays": number | null, "confirm": true,
// "version"}: the owner chooses a period, or keeps everything indefinitely.
// Dual confirms the workspace owner and the current policy.

export async function GET(request: Request) {
  return readRoute(request, {
    category: "dual_workspace_retention",
    limits: ({ token }) => [
      {
        category: "retention-ip",
        key: [clientAddress(request)],
        limit: 60,
        windowMs: 60 * 1000,
      },
      {
        category: "retention-session",
        key: [sessionKey(token)],
        limit: 30,
        windowMs: 60 * 1000,
      },
    ],
    run: async ({ context, token }) => ({
      body: { retention: await readWorkspaceRetention(context, token) },
    }),
  });
}

export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "dual_workspace_retention",
    limits: ({ token }) => [
      {
        category: "retention-change-ip",
        key: [clientAddress(request)],
        limit: 20,
        windowMs: 60 * 60 * 1000,
      },
      {
        category: "retention-change-session",
        key: [sessionKey(token)],
        limit: 10,
        windowMs: 60 * 60 * 1000,
      },
    ],
    run: async ({ body, context, token }) => ({
      body: await chooseWorkspaceRetention(context, token, {
        confirm: body.confirm,
        periodDays: body.periodDays,
        version: body.version,
        mainnetReviewSha256: body.mainnetReviewSha256,
      }),
    }),
  });
}
