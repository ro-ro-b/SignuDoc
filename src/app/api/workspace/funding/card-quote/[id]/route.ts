import { readCardTopup } from "@/lib/dual-workspace/card-topup";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { readRoute } from "@/lib/dual-workspace/routes";

export const maxDuration = 60;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const organizationId = new URL(request.url).searchParams.get(
    "organizationId",
  );
  return readRoute(request, {
    category: "dual_workspace_card_topup_status",
    limits: ({ token }) => [
      {
        category: "card-topup-status-ip",
        key: [clientAddress(request)],
        limit: 90,
        windowMs: 60_000,
      },
      {
        category: "card-topup-status-session",
        key: [sessionKey(token)],
        limit: 30,
        windowMs: 60_000,
      },
    ],
    run: async ({ context, token }) => ({
      body: {
        topup: await readCardTopup(context, token, { id, organizationId }),
      },
    }),
  });
}
