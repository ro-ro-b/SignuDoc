import { NextResponse } from "next/server";
import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { verifiedPrivateRequester } from "@/lib/agent-job-requests/authority";
import type { SenderPresence } from "@/lib/dual-tenant/authority";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { NO_STORE } from "@/lib/dual-workspace/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { repeatAction } from "@/lib/private-agent-repeat/protocol";
import {
  approveRepeatOrder,
  readRepeatOrders,
  revokeRepeatOrder,
  type RepeatOwner,
} from "@/lib/private-agent-repeat/store";

export const dynamic = "force-dynamic";
type Route = { params: Promise<{ sourceJobId: string }> };
const unavailable = () =>
  NextResponse.json(
    { error: "The agent Sandbox is unavailable." },
    { status: 404, headers: NO_STORE },
  );
function owner(presence: SenderPresence): RepeatOwner {
  return {
    workspaceId: presence.workspace.id,
    role: presence.session.row.role,
    walletId: presence.session.row.walletId ?? "",
  };
}
export async function GET(request: Request, { params }: Route) {
  if (!privateJobsOrigin()) return unavailable();
  const { sourceJobId } = await params;
  return tenantOwnerRead(request, {
    category: "agent-repeat-read",
    run: async ({ context, presence }) => ({
      view: {
        ...(await readRepeatOrders(
          context.database,
          owner(presence),
          sourceJobId,
        )),
        paymentApprover: presence.session.secrets.email,
      },
    }),
  });
}
export async function POST(request: Request, { params }: Route) {
  if (!privateJobsOrigin()) return unavailable();
  const { sourceJobId } = await params;
  return tenantWrite(request, {
    category: "agent-repeat-approval",
    limits: { write: 15 },
    run: async ({ body, context, presence }) => {
      const parsed = repeatAction.safeParse(body);
      if (!parsed.success)
        throw new TenantError(
          "invalid_request",
          "Check the selected order, AUD limit, delivery deadline and approval expiry.",
          400,
        );
      const action = parsed.data;
      await verifiedPrivateRequester(presence);
      const actor = owner(presence);
      let jobId: string | undefined;
      if (action.action === "approve") {
        jobId = await approveRepeatOrder(context, actor, sourceJobId, action);
      } else {
        await revokeRepeatOrder(
          context.database,
          actor,
          sourceJobId,
          action.approvalId,
        );
      }
      return {
        jobId,
        view: {
          ...(await readRepeatOrders(context.database, actor, sourceJobId)),
          paymentApprover: presence.session.secrets.email,
        },
      };
    },
  });
}
