-- Classic sender accounts and sessions are independent of Dual workspaces.
create table public.classic_account_mcp_grants (
  id uuid primary key,
  user_id text not null references public."user"(id) on delete cascade,
  session_id text not null references public.session(id) on delete cascade,
  origin text not null,
  name text not null check (length(name) between 1 and 64),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  scopes text[] not null check (cardinality(scopes) between 1 and 3 and array_position(scopes, null) is null
    and scopes <@ array['classic:read', 'classic:prepare', 'classic:send']::text[]),
  created_at bigint not null,
  expires_at bigint not null check (expires_at > created_at and expires_at <= created_at + 14400000),
  revoked_at bigint
);
create index classic_account_mcp_grants_user on public.classic_account_mcp_grants(user_id, origin);
create index classic_account_mcp_grants_session on public.classic_account_mcp_grants(session_id);

-- Claim before a sender write. Losing the response can never repeat a draft
-- creation or a mail delivery. A matching finished result can be read again.
create table public.classic_account_mcp_operations (
  user_id text not null references public."user"(id) on delete cascade,
  request_id uuid not null,
  operation text not null,
  input_hash text not null check (input_hash ~ '^[0-9a-f]{64}$'),
  result jsonb,
  primary key (user_id, request_id)
);
