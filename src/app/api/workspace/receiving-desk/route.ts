import { z } from "zod";
import { outcomesAvailable } from "@/lib/agent-outcomes/available";
import { deskActions } from "@/lib/agent-outcomes/contracts";
import {
  allowDelivery,
  deskOverview,
  revokeDelivery,
} from "@/lib/agent-outcomes/desks";
import { proveOutcomeOwner } from "@/lib/agent-outcomes/dual";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";

export const dynamic = "force-dynamic";
const scope = { expectedWorkspaceId: z.string().min(1).max(160) };
const cmds = z.discriminatedUnion("action", [
  z.object({ ...scope, action: z.literal("lookup"), code: z.uuid() }),
  z.object({
    ...scope,
    action: z.literal("grant"),
    code: z.uuid(),
    kind: z.enum(deskActions),
    deskName: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[^\p{Cc}\p{Cs}]+$/u),
  }),
  z.object({ ...scope, action: z.literal("revoke"), permissionId: z.uuid() }),
]);
function check(id: string, value: string | null) {
  if (id !== value)
    throw new TenantError("mismatch", "Reopen your receiving desk.", 409);
}
export function GET(req: Request) {
  if (!outcomesAvailable()) return new Response(null, { status: 404 });
  return tenantOwnerRead(req, {
    category: "receiving_desk_read",
    async run({ context, presence: { workspace } }) {
      check(
        workspace.id,
        new URL(req.url).searchParams.get("expectedWorkspaceId"),
      );
      const { desk, permissions, requests } = await deskOverview(
        context.database,
        workspace,
      );
      return { desk, permissions, requests };
    },
  });
}
export function POST(req: Request) {
  if (!outcomesAvailable()) return new Response(null, { status: 404 });
  return tenantWrite(req, {
    category: "receiving_desk_write",
    async run({ context, presence, body }) {
      const parsed = cmds.safeParse(body);
      if (!parsed.success)
        throw new TenantError(
          "invalid_request",
          "Check the sender code and request type.",
          400,
        );
      const cmd = parsed.data,
        w = presence.workspace;
      check(w.id, cmd.expectedWorkspaceId);
      if (cmd.action === "lookup") {
        const r = await context.database.query(
          "select i.name,i.identity->>'organizationId' as organization from agent_outcome_issuers i join dual_workspaces w on w.id=i.workspace_id where i.code=$1 and w.status='active' and w.organization_id=i.identity->>'organizationId' and lower(w.wallet_address)=i.identity->>'address'",
          [cmd.code],
        );
        if (!r.rows[0])
          throw new TenantError(
            "not_found",
            "No registered sender matches that code.",
            404,
          );
        return { sender: r.rows[0] };
      }
      if (cmd.action === "revoke") {
        await revokeDelivery(context.database, w, cmd.permissionId);
        return { revoked: true };
      }
      return {
        route: await allowDelivery(
          context.database,
          w,
          await proveOutcomeOwner(context, presence),
          { code: cmd.code, action: cmd.kind, deskName: cmd.deskName },
        ),
      };
    },
  });
}
