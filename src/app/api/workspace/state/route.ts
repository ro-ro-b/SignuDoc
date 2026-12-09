import { readView } from "@/lib/dual-workspace/flow";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { readRoute } from "@/lib/dual-workspace/routes";

// Where this browser's workspace sign-in stands, so that a refresh or a
// restart carries on from the server's record. Reads the database only.

export async function GET(request: Request) {
  return readRoute(request, {
    category: "dual_workspace_state",
    limits: ({ token }) => [
      {
        category: "state-ip",
        key: [clientAddress(request)],
        limit: 120,
        windowMs: 60 * 1000,
      },
      {
        category: "state-session",
        key: [sessionKey(token)],
        limit: 60,
        windowMs: 60 * 1000,
      },
    ],
    run: ({ context, token }) => readView(context, token),
  });
}
