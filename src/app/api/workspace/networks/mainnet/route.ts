import { readMainnetWorkspace } from "@/lib/dual-workspace/console";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { readRoute } from "@/lib/dual-workspace/routes";

export const maxDuration = 60;

export async function GET(request: Request) {
  return readRoute(request, {
    category: "workspace_mainnet",
    limits: ({ token }) => [
      { category: "workspace-network-ip", key: [clientAddress(request)], limit: 90, windowMs: 60_000 },
      { category: "workspace-network-session", key: [sessionKey(token)], limit: 30, windowMs: 60_000 },
    ],
    run: async ({ context, token }) => ({ body: await readMainnetWorkspace(context, token) }),
  });
}
