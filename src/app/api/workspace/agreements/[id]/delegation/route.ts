import {
  delegationView,
  exerciseDelegation,
  manageDelegation,
} from "@/lib/dual-tenant/delegation";
import {
  tenantApproverWrite,
  tenantRead,
  tenantWrite,
} from "@/lib/dual-tenant/http";

export const maxDuration = 60;
type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, route: RouteContext) {
  const { id } = await route.params;
  return tenantRead(request, {
    category: "dual_delegation_read",
    run: async ({ context, presence }) => ({
      delegation: await delegationView(context, presence, id),
    }),
  });
}

// Owner grant or revoke. The member's PATCH uses their own current workspace session.
export async function POST(request: Request, route: RouteContext) {
  const { id } = await route.params;
  return tenantWrite(request, {
    category: "dual_delegation_manage",
    run: async ({ body, context, presence }) => {
      const result = await manageDelegation(context, presence, id, body);
      if (result?.mainnetReview) return result;
      return {
        delegation: await delegationView(
          context,
          { ...presence, role: "owner" },
          id,
        ),
      };
    },
  });
}
export async function PATCH(request: Request, route: RouteContext) {
  const { id } = await route.params;
  return tenantApproverWrite(request, {
    category: "dual_delegation_exercise",
    run: async ({ body, context, presence }) => {
      await exerciseDelegation(context, presence, id, body);
      return { delegation: await delegationView(context, presence, id) };
    },
  });
}
