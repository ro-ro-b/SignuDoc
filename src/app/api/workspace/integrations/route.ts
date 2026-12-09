import { tenantWrite, tenantOwnerRead } from "@/lib/dual-tenant/http";
import { manageIntegration } from "@/lib/dual-tenant/integration";
import { listTenantTemplates } from "@/lib/dual-tenant/templates";
export const POST = (request: Request) =>
  tenantWrite(request, {
    category: "integration_manage",
    limits: { write: 10 },
    run: ({ context, presence, body }) =>
      manageIntegration(context, presence, body),
  });
export const GET = (request: Request) =>
  tenantOwnerRead(request, {
    category: "integration_settings",
    run: async ({ context, presence }) => {
      const workspace = presence.workspace.id,
        db = context.database;
      const [templates, grants] = await Promise.all([
        listTenantTemplates(db, workspace),
        db.query(
          `select g.id,g.template_id,g.origin,g.expires_at,g.revoke_requested,
        case when a.receipt is null then g.request_key end as pending_key, ((g.expires_at-g.created_at)/60000)::int as minutes,
        a.receipt->>'objectId' as object_id, r.receipt->>'actionId' as revoke_action
        from dual_integration_grants g left join dual_integration_actions a on a.grant_id=g.id and a.kind='grant'
        left join dual_integration_actions r on r.grant_id=g.id and r.kind='revoke'
        where g.workspace_id=$1 order by g.created_at desc limit 100`,
          [workspace],
        ),
      ]);
      return {
        templates: templates
          .filter(
            (t) =>
              t.roleNames.length === 1 &&
              !t.approvalApprover &&
              !t.approvalRoute &&
              !t.approvalUnavailable &&
              t.conditionalThreshold === undefined,
          )
          .map(({ id, name }) => ({ id, name })),
        grants: grants.rows,
      };
    },
  });
