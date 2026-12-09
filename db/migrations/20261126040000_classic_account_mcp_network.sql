-- A classic token belongs to exactly one SignuDoc network, even if two
-- installations share a database during a managed deployment transition.
alter table public.classic_account_mcp_grants
  add column network text not null default 'sandbox'
  check (network in ('sandbox', 'mainnet'));

create index classic_account_mcp_grants_network
  on public.classic_account_mcp_grants(user_id, origin, network);
