-- A separate connector credential can use one owner's existing session until
-- that session ends. Only a digest of the random connector token is stored.
create table public.dual_workspace_mcp_grants (
  id uuid primary key,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  session_id text not null references public.dual_workspace_sessions(id) on delete cascade,
  workspace_id text not null references public.dual_workspaces(id) on delete cascade,
  owner_wallet_id text not null,
  organization_id text not null check (organization_id ~ '^[0-9a-f]{24}$'),
  origin text not null,
  network text not null check (network in ('sandbox', 'mainnet')),
  name text not null check (char_length(name) between 1 and 64),
  scopes text[] not null check (
    cardinality(scopes) between 1 and 3 and array_position(scopes, null) is null and
    scopes <@ array['workspace:read','agreements:prepare','workspace:operate']::text[]
  ),
  created_at bigint not null,
  expires_at bigint not null check (expires_at > created_at and expires_at <= created_at + 14400000),
  revoked_at bigint
);
create index dual_workspace_mcp_grants_workspace_idx on public.dual_workspace_mcp_grants(workspace_id, expires_at)
  where revoked_at is null;
create index dual_workspace_mcp_grants_session_idx on public.dual_workspace_mcp_grants(session_id);
