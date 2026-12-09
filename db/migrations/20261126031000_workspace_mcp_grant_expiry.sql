-- Workspace agent access offers up to seven days. The application also
-- caps each grant at the absolute expiry of the workspace session that issued it.
alter table public.dual_workspace_mcp_grants
  drop constraint dual_workspace_mcp_grants_check,
  add constraint dual_workspace_mcp_grants_expiry_limit
    check (expires_at > created_at and expires_at <= created_at + 604800000);
