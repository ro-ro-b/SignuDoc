import { checkClaim } from "@/lib/dual-workspace/faucet";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// "Check with Dual" for a claim: reads the faucet and the balance back and
// settles the claim from what they show. Never sends a claim.

export const maxDuration = 30;

export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "dual_workspace_faucet_check",
    limits: ({ token }) => [
      {
        category: "faucet-check-ip",
        key: [clientAddress(request)],
        limit: 60,
        windowMs: 10 * 60 * 1000,
      },
      {
        category: "faucet-check-session",
        key: [sessionKey(token)],
        limit: 30,
        windowMs: 10 * 60 * 1000,
      },
    ],
    run: async ({ body, context, token }) => ({
      body: {
        result: await checkClaim(context, token, { claimId: body.claimId }),
      },
    }),
  });
}
