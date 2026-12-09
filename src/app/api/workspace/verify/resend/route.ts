import { resendConfirmation } from "@/lib/dual-workspace/flow";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// Asks Dual to send another confirmation code to the account's own address.

export const maxDuration = 30;

export async function POST(request: Request) {
  return mutationRoute(request, {
    botCheck: true,
    category: "dual_workspace_resend",
    limits: ({ token }) => [
      {
        category: "resend-ip",
        key: [clientAddress(request)],
        limit: 10,
        windowMs: 60 * 60 * 1000,
      },
      {
        category: "resend-session",
        key: [sessionKey(token)],
        limit: 3,
        windowMs: 15 * 60 * 1000,
      },
    ],
    run: async ({ context, token }) => {
      const result = await resendConfirmation(context, token);

      return {
        body: { sent: result.view.step === "verify", view: result.view },
        session: result.session,
      };
    },
  });
}
