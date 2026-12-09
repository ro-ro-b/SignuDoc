-- Native OAuth grants cannot be used on the legacy, mixed-account resource.
alter table public.dual_workspace_mcp_grants
  add column audience_path text not null default '/api/mcp'
    check (audience_path in ('/api/mcp', '/api/mcp/connect'));

-- Public native clients. Redirects are validated as exact loopback URLs by
-- registration and compared byte-for-byte at authorization and redemption.
create table public.dual_workspace_mcp_oauth_clients (
  id uuid primary key,
  name text not null check (char_length(name) between 1 and 64),
  redirect_uris text[] not null check (cardinality(redirect_uris) between 1 and 5),
  origin text not null,
  network text not null check (network in ('sandbox','mainnet')),
  created_at bigint not null,
  expires_at bigint not null,
  revoked_at bigint
);

-- A request can be decided once. A code is an opaque random secret whose
-- digest alone is retained; redemption and grant creation share one statement.
create table public.dual_workspace_mcp_oauth_requests (
  id uuid primary key,
  client_id uuid not null references public.dual_workspace_mcp_oauth_clients(id) on delete cascade,
  query_hash text not null check (query_hash ~ '^[0-9a-f]{64}$'),
  origin text not null,
  network text not null check (network in ('sandbox','mainnet')),
  redirect_uri text not null,
  resource text not null,
  scopes text[] not null,
  challenge text not null check (challenge ~ '^[A-Za-z0-9_-]{43}$'),
  created_at bigint not null,
  expires_at bigint not null,
  decided_at bigint,
  code_hash text unique check (code_hash ~ '^[0-9a-f]{64}$'),
  code_expires_at bigint,
  consumed_at bigint,
  session_id text references public.dual_workspace_sessions(id) on delete cascade,
  workspace_id text references public.dual_workspaces(id) on delete cascade,
  owner_wallet_id text,
  organization_id text,
  grant_expires_at bigint
);
create index dual_workspace_mcp_oauth_requests_expiry on public.dual_workspace_mcp_oauth_requests(expires_at);
