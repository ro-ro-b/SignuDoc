import { claimFaucet } from "@/lib/dual-workspace/faucet";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// The Sandbox faucet, on the person's confirmed click only:
// {"organizationId", "amount", "confirm": true}. Sent once to Dual
// Sandbox, never repeated, then read back.

// Two reads, the claim, and two read-backs.
export const maxDuration = 60;

export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "dual_workspace_faucet_claim",
    limits: ({ token }) => [
      {
        category: "faucet-ip",
        key: [clientAddress(request)],
        limit: 20,
        windowMs: 60 * 60 * 1000,
      },
      {
        category: "faucet-session",
        key: [sessionKey(token)],
        limit: 5,
        windowMs: 60 * 60 * 1000,
      },
    ],
    run: async ({ body, context, token }) => ({
      body: {
        result: await claimFaucet(context, token, {
          amount: body.amount,
          confirm: body.confirm,
          organizationId: body.organizationId,
        }),
      },
    }),
  });
}
