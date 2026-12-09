import { z } from "zod";
import { WorkValidationError } from "@/lib/agent-workbench/model";
import {
  listWorkCases,
  readWorkCase,
  saveWorkCase,
} from "@/lib/agent-workbench/store";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { currentSignuDocApp } from "@/lib/signudoc-app";

export const dynamic = "force-dynamic";

const version = z.number().int().nonnegative().max(2_147_483_646);
const command = z.object({
  expectedWorkspaceId: z.string().min(1).max(160),
  caseId: z.uuid(),
  requestId: z.uuid(),
  expectedVersion: version,
  plan: z.unknown(),
  facts: z.unknown(),
});
function available() {
  return (
    currentSignuDocApp() === "agents" &&
    (process.env.DUAL_WORKSPACE_NETWORK?.trim().toLowerCase() || "sandbox") ===
      "sandbox"
  );
}
function requireScope(expected: string | null, actual: string) {
  if (expected !== actual)
    throw new TenantError(
      "mismatch",
      "Reopen the work studio in your current workspace.",
      409,
    );
}

export function GET(request: Request) {
  if (!available()) return new Response(null, { status: 404 });
  return tenantOwnerRead(request, {
    category: "agent_workbench_read",
    async run({ context, presence: { workspace } }) {
      const p = new URL(request.url).searchParams;
      requireScope(p.get("expectedWorkspaceId"), workspace.id);
      const caseId = p.get("caseId");
      const requestedVersion = p.get("version");
      if (caseId === null && requestedVersion === null)
        return { cases: await listWorkCases(context.database, workspace) };
      if (
        !z.uuid().safeParse(caseId).success ||
        !caseId ||
        (requestedVersion !== null &&
          (!/^[1-9]\d*$/.test(requestedVersion) ||
            !version.safeParse(Number(requestedVersion)).success))
      ) {
        throw new TenantError(
          "not_found",
          "This saved work is unavailable.",
          404,
        );
      }
      return {
        record: await readWorkCase(
          context.database,
          workspace,
          caseId,
          requestedVersion === null ? undefined : Number(requestedVersion),
        ),
      };
    },
  });
}

export function POST(request: Request) {
  if (!available()) return new Response(null, { status: 404 });
  return tenantWrite(request, {
    category: "agent_workbench_write",
    maxBodyBytes: 250_000,
    async run({ body, context, presence: { workspace } }) {
      const parsed = command.safeParse(body);
      if (!parsed.success)
        throw new TenantError(
          "invalid_request",
          "Check the work plan and try saving again.",
          400,
        );
      requireScope(parsed.data.expectedWorkspaceId, workspace.id);
      try {
        return {
          record: await saveWorkCase(context.database, workspace, parsed.data),
        };
      } catch (error) {
        if (error instanceof WorkValidationError)
          throw new TenantError("invalid_request", error.message, 400);
        throw error;
      }
    },
  });
}
