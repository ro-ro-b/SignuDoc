import { z } from "zod";
import { outcomesAvailable } from "@/lib/agent-outcomes/available";
import { OutcomeValidationError } from "@/lib/agent-outcomes/analysis";
import { deskActions } from "@/lib/agent-outcomes/contracts";
import {
  allowDelivery,
  deskOverview,
  registerIssuer,
  revokeDelivery,
} from "@/lib/agent-outcomes/desks";
import {
  OutcomeApprovalPending,
  proveOutcomeOwner,
} from "@/lib/agent-outcomes/dual";
import { approveOutcome } from "@/lib/agent-outcomes/handoff";
import {
  listOutcomes,
  readOutcome,
  saveOutcome,
} from "@/lib/agent-outcomes/records";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { NO_STORE } from "@/lib/dual-workspace/http";

export const dynamic = "force-dynamic";
export const maxDuration = 120;
const scope = { expectedWorkspaceId: z.string().min(1).max(160) };
const id = z.uuid();
const n = z.number().int().positive().max(2147483646);
const desk = {
  kind: z.enum(deskActions),
  deskName: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\p{Cc}\p{Cs}]+$/u),
};
const command = z.discriminatedUnion("action", [
  z.object({
    ...scope,
    action: z.literal("save"),
    caseId: id,
    expectedVersion: z.number().int().min(0).max(2147483645),
    requestId: id,
    input: z.unknown(),
  }),
  z.object({
    ...scope,
    action: z.literal("approve"),
    caseId: id,
    version: n,
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    permissionId: id,
  }),
  z.object({ ...scope, action: z.literal("register-issuer") }),
  z.object({ ...scope, action: z.literal("connect-self"), ...desk }),
  z.object({ ...scope, action: z.literal("grant"), ...desk, code: id }),
  z.object({ ...scope, action: z.literal("revoke"), permissionId: id }),
]);
function match(actual: string, expected: string | null) {
  if (actual !== expected)
    throw new TenantError(
      "mismatch",
      "Reopen this page in your current workspace.",
      409,
    );
}
export function GET(request: Request) {
  if (!outcomesAvailable()) return new Response(null, { status: 404 });
  return tenantOwnerRead(request, {
    category: "agent_outcome_read",
    async run({ context, presence: { workspace } }) {
      const params = new URL(request.url).searchParams;
      match(workspace.id, params.get("expectedWorkspaceId"));
      const c = params.get("caseId"),
        v = params.get("version");
      if (c === null && v === null) {
        const [cases, desk] = await Promise.all([
          listOutcomes(context.database, workspace),
          deskOverview(context.database, workspace),
        ]);
        return { cases, ...desk };
      }
      if (
        !c ||
        !id.safeParse(c).success ||
        (v !== null &&
          (!/^[1-9]\d*$/.test(v) || !n.safeParse(Number(v)).success))
      )
        throw new TenantError("not_found", "This version is unavailable.", 404);
      return {
        record: await readOutcome(
          context.database,
          workspace,
          c,
          v === null ? undefined : Number(v),
        ),
      };
    },
  });
}
export function POST(request: Request) {
  if (!outcomesAvailable()) return new Response(null, { status: 404 });
  return tenantWrite(request, {
    category: "agent_outcome_write",
    maxBodyBytes: 2_000_000,
    async run({ context, presence, body }) {
      const cmd = command.safeParse(body);
      if (!cmd.success)
        throw new TenantError(
          "invalid_request",
          "Check the outcome details and try again.",
          400,
        );
      const input = cmd.data,
        w = presence.workspace;
      match(w.id, input.expectedWorkspaceId);
      try {
        switch (input.action) {
          case "save":
            return { record: await saveOutcome(context.database, w, input) };
          case "approve":
            return {
              confirmation: await approveOutcome(context, presence, input),
            };
          case "register-issuer":
            return {
              issuerCode: (
                await registerIssuer(
                  context.database,
                  w,
                  await proveOutcomeOwner(context, presence),
                )
              ).code,
            };
          case "connect-self":
          case "grant":
            return {
              route: await allowDelivery(
                context.database,
                w,
                await proveOutcomeOwner(context, presence),
                {
                  action: input.kind,
                  deskName: input.deskName,
                  code: input.action === "grant" ? input.code : undefined,
                },
              ),
            };
          case "revoke":
            await revokeDelivery(context.database, w, input.permissionId);
            return { revoked: true };
        }
      } catch (error) {
        if (error instanceof OutcomeApprovalPending)
          return Response.json(
            { code: error.code, reason: error.reason, error: error.message },
            { status: error.status, headers: NO_STORE },
          );
        if (error instanceof OutcomeValidationError)
          throw new TenantError("invalid_request", error.message, 400);
        throw error;
      }
    },
  });
}
