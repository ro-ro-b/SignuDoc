import { requestSignInCode } from "@/lib/dual-workspace/flow";
import { clientAddress } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// Returning senders: Dual emails a one-time code to this address. The
// answer is the same whether or not the address has an account.

export const maxDuration = 30;

export async function POST(request: Request) {
  return mutationRoute(request, {
    botCheck: true,
    category: "dual_workspace_sign_in_code",
    limits: ({ body }) => [
      {
        category: "sign-in-code-ip",
        key: [clientAddress(request)],
        limit: 10,
        windowMs: 60 * 60 * 1000,
      },
      {
        category: "sign-in-code-email",
        key: [
          typeof body.email === "string" ? body.email.trim().toLowerCase() : "",
        ],
        limit: 5,
        windowMs: 60 * 60 * 1000,
      },
    ],
    run: ({ body, context, token }) =>
      requestSignInCode(context, token, { email: body.email }),
  });
}
