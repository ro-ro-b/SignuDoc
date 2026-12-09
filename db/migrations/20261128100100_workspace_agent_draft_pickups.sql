-- A short lease advertises a connected client for a single template.
-- Removing either the grant or template also removes its pickup lease.
create table public.signudoc_agent_draft_pickups (
  grant_id uuid not null references public.dual_workspace_mcp_grants(id) on delete cascade,
  template_id text not null references public.dual_tenant_agreement_templates(id) on delete cascade,
  ready_until bigint not null,
  primary key (grant_id, template_id)
);
