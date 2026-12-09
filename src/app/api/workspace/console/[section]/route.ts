import {
  isConsoleSection,
  readFunding,
  readList,
  readOverview,
} from "@/lib/dual-workspace/console";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { readRoute } from "@/lib/dual-workspace/routes";

// The console's reads, live from Dual for the signed-in person's own
// organization: overview, funding, activity, objects, templates. The
// organization comes from the session's workspace, never from the request.

export const maxDuration = 30;

type RouteContext = { params: Promise<{ section: string }> };

export async function GET(request: Request, routeContext: RouteContext) {
  const { section } = await routeContext.params;

  return readRoute(request, {
    category: "dual_workspace_console",
    limits: ({ token }) => [
      {
        category: "console-ip",
        key: [clientAddress(request)],
        limit: 120,
        windowMs: 60 * 1000,
      },
      {
        category: "console-session",
        key: [sessionKey(token)],
        limit: 40,
        windowMs: 60 * 1000,
      },
    ],
    run: async ({ context, token }) => {
      if (!isConsoleSection(section)) {
        throw new WorkspaceError(
          "not_found",
          "No such part of the console.",
          404,
        );
      }

      if (section === "overview") {
        return { body: { overview: await readOverview(context, token) } };
      }

      if (section === "funding") {
        return { body: { funding: await readFunding(context, token) } };
      }

      return { body: { list: await readList(context, token, section) } };
    },
  });
}
