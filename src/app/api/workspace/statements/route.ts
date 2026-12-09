import { recentStatements } from "@/lib/demo-statement/journal";
import {
  issueDemoStatement,
  requireDemoStatementWorkspace,
  statementStatus,
} from "@/lib/demo-statement/service";
import { withTenantWorkDeadline } from "@/lib/dual-tenant/context";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { NO_STORE } from "@/lib/dual-workspace/http";

export const maxDuration = 60;

export function GET(request: Request) {
  return tenantOwnerRead(request, {
    category: "demo_statement_list",
    run: async ({ context, presence }) => {
      const workspaceId = requireDemoStatementWorkspace(context, presence);
      const rows = await recentStatements(context.database, workspaceId);
      return {
        statements: rows.map((row) => ({
          ...statementStatus(row.reference, row.issued),
          requestId: row.request_id,
          closingBalanceCents: row.closing_balance_cents,
        })),
      };
    },
  });
}

export function POST(request: Request) {
  return tenantWrite(request, {
    category: "demo_statement_issue",
    maxBodyBytes: 1024,
    run: async ({ context, presence, body }) => {
      const result = await issueDemoStatement(
        withTenantWorkDeadline(context, context.now() + 47_000),
        presence,
        body,
      );
      return Response.json(result, {
        status: result.status === "issued" ? 200 : 202,
        headers: NO_STORE,
      });
    },
  });
}
