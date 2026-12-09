import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import {
  controlInvitation,
  invitationControlView,
} from "@/lib/dual-tenant/link-controls";
export const maxDuration = 60;
type Context = { params: Promise<{ id: string }> };
export async function GET(request: Request, route: Context) {
  const { id } = await route.params;
  return tenantOwnerRead(request, {
    category: "dual_invitation_controls",
    run: async ({ context, presence }) =>
      invitationControlView(context, presence, id),
  });
}
export async function POST(request: Request, route: Context) {
  const { id } = await route.params;
  return tenantWrite(request, {
    category: "dual_invitation_control",
    run: async ({ context, presence, body }) =>
      controlInvitation(context, presence, id, body),
  });
}
