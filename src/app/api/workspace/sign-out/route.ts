import { signOut } from "@/lib/dual-workspace/flow";
import { clientAddress } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";

// Ends the workspace session here and at Dual (with the refresh token, as
// Dual asks), and clears the cookie.

export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "dual_workspace_sign_out",
    limits: () => [
      {
        category: "sign-out-ip",
        key: [clientAddress(request)],
        limit: 60,
        windowMs: 15 * 60 * 1000,
      },
    ],
    run: ({ context, token }) => signOut(context, token),
  });
}
