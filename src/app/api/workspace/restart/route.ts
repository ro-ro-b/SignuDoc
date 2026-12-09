import { restartFlow } from "@/lib/dual-workspace/flow";
import { clientAddress } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// "Use a different email": gives up the sign-up or sign-in in progress in
// this browser, and signs that Dual session out.

export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "dual_workspace_restart",
    limits: () => [
      {
        category: "restart-ip",
        key: [clientAddress(request)],
        limit: 30,
        windowMs: 15 * 60 * 1000,
      },
    ],
    run: ({ context, token }) => restartFlow(context, token),
  });
}
