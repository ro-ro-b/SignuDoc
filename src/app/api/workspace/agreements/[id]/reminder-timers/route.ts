import { lookupTimerDelivery } from "@/lib/dual-tenant/reminder-timer-worker";
import { tenantRead, tenantWrite } from "@/lib/dual-tenant/http";
import {
  manageReminderTimer,
  timedReminderView,
} from "@/lib/dual-tenant/timed-reminders";

export const maxDuration = 60;
type Params = { params: Promise<{ id: string }> };
export async function GET(request: Request, { params }: Params) {
  const { id } = await params;
  return tenantRead(request, {
    category: "dual_reminder_timer_view",
    run: async ({ context, presence }) => ({
      view: await timedReminderView(context, presence, id),
    }),
  });
}
export async function POST(request: Request, { params }: Params) {
  const { id } = await params;
  return tenantWrite(request, {
    category: "dual_reminder_timer_manage",
    run: async ({ context, presence, body }) => {
      if (body.action === "lookup")
        await lookupTimerDelivery(context, presence, id, body);
      else {
        const result = await manageReminderTimer(context, presence, id, body);
        if (result?.mainnetReview) return result;
      }
      return {
        view: await timedReminderView(
          context,
          { workspace: presence.workspace, role: "owner" },
          id,
        ),
      };
    },
  });
}
