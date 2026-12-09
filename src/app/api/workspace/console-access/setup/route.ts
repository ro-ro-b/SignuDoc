import { requestConsoleSetupEmail } from "@/lib/dual-workspace/console-access";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

export const maxDuration = 30;

export async function POST(request: Request) {
  return mutationRoute(request, {
    botCheck: true,
    category: "dual_workspace_console_password",
    limits: ({ token }) => [
      {
        category: "console-password-ip",
        key: [clientAddress(request)],
        limit: 10,
        windowMs: 60 * 60 * 1000,
      },
      {
        category: "console-password-session",
        key: [sessionKey(token)],
        limit: 1,
        windowMs: 60 * 1000,
      },
    ],
    run: async ({ body, context, token }) => ({
      body: await requestConsoleSetupEmail(context, token, {
        confirm: body.confirm,
        expectedEmail: body.expectedEmail,
        organizationId: body.organizationId,
      }),
    }),
  });
}
