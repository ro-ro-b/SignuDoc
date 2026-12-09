-- Issuance requires an explicit new grant. Existing signing grants keep their scopes.
alter table public.dual_workspace_mcp_grants
  drop constraint dual_workspace_mcp_grants_scopes_check,
  add constraint dual_workspace_mcp_grants_scopes_check check (
    cardinality(scopes) between 1 and 4 and array_position(scopes, null) is null and
    scopes <@ array['workspace:read','agreements:prepare','workspace:operate','documents:issue']::text[]
  );
