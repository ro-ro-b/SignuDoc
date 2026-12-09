import { startSignup } from "@/lib/dual-workspace/flow";
import { clientAddress } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// Step one of a new workspace: a Dual account for this email, made with
// Dual's own sign-up. Dual emails the confirmation code; SignuDoc sends
// nothing and creates no local account.

export const maxDuration = 30;

export async function POST(request: Request) {
  return mutationRoute(request, {
    botCheck: true,
    category: "dual_workspace_signup",
    limits: ({ body }) => [
      {
        category: "signup-ip",
        key: [clientAddress(request)],
        limit: 10,
        windowMs: 60 * 60 * 1000,
      },
      {
        category: "signup-email",
        key: [
          typeof body.email === "string" ? body.email.trim().toLowerCase() : "",
        ],
        limit: 3,
        windowMs: 60 * 60 * 1000,
      },
    ],
    run: ({ body, context, token }) =>
      startSignup(context, token, {
        consolePassword: body.consolePassword,
        consent: body.consent,
        email: body.email,
        organizationName: body.organizationName,
      }),
  });
}
