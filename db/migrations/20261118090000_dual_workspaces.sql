-- Dual workspaces (src/lib/dual-workspace): a sender who signs up here signs
-- up to a new Dual organization of their own and works in a console for it.
--
-- None of this is a local account. Nothing here references public."user",
-- carries a role, or is matched to a local account by email. Every time is
-- in milliseconds since the epoch, taken from the server's clock.
--
-- dual_workspaces: one row per Dual account that started (or owns) a
-- workspace here. A self-service Dual account can own one organization, so
-- one row per account.
--   fqdn    generated here and stored BEFORE the organization is created:
--           it is how a later read proves an organization is the one this
--           app asked for, after a lost or uncertain answer.
--   status  intent      about to ask Dual to create it
--           dispatched  asked once; the answer has not been confirmed yet
--           active      created, owned by this account, read back, in use
--           failed      Dual refused; nothing was created
--           conflict    the account owns an organization this app did not
--                       create; it is never taken over
--
-- dual_workspace_sessions: one row per browser session. The id is the
-- SHA-256 of the random cookie value. `sealed` holds Dual's access and
-- refresh tokens and the email, encrypted with AES-256-GCM (crypto.ts) under
-- the key named by key_id. One refresh runs at a time (the lease), because
-- Dual's refresh tokens work once.
--
-- dual_workspace_faucet_claims: each Sandbox faucet claim made from here.
-- A claim is recorded as dispatched before its single POST and is never sent
-- again. At most one claim per workspace may be open (dispatched or
-- uncertain) at a time.

create table if not exists public.dual_workspaces (
  id text primary key,
  wallet_id text not null unique,
  wallet_address text,
  organization_id text unique,
  organization_name text not null,
  fqdn text not null unique,
  status text not null
    check (status in ('intent', 'dispatched', 'active', 'failed', 'conflict')),
  last_problem text,
  dispatched_at bigint,
  activated_at bigint,
  created_at bigint not null,
  updated_at bigint not null,
  check (status <> 'active' or organization_id is not null),
  check (organization_id is null or organization_id ~ '^[0-9a-f]{24}$')
);

create table if not exists public.dual_workspace_sessions (
  id text primary key check (id ~ '^[0-9a-f]{64}$'),
  stage text not null
    check (stage in ('sign_in', 'verify', 'create', 'active')),
  wallet_id text,
  workspace_id text references public.dual_workspaces(id) on delete cascade,
  sealed bytea not null,
  key_id text not null,
  access_org_id text,
  access_expires_at bigint,
  refresh_lease_id text,
  refresh_lease_until bigint,
  version integer not null default 0,
  created_at bigint not null,
  last_seen_at bigint not null,
  expires_at bigint not null,
  check (stage <> 'active' or workspace_id is not null),
  check (stage = 'sign_in' or wallet_id is not null)
);

create index if not exists dual_workspace_sessions_expires_at_idx
  on public.dual_workspace_sessions (expires_at);

create index if not exists dual_workspace_sessions_wallet_id_idx
  on public.dual_workspace_sessions (wallet_id);

create table if not exists public.dual_workspace_faucet_claims (
  id text primary key,
  workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  organization_id text not null check (organization_id ~ '^[0-9a-f]{24}$'),
  network text not null check (network = 'sandbox'),
  state text not null
    check (state in (
      'dispatched',
      'credited',
      'confirmed',
      'cooldown',
      'rejected',
      'uncertain',
      'not_applied'
    )),
  amount text,
  balance_before text,
  balance_after text,
  balance_readback text,
  next_claim_at bigint,
  http_status integer,
  error_code integer,
  detail text,
  dispatched_at bigint not null,
  resolved_at bigint,
  confirmed_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);

create unique index if not exists dual_workspace_faucet_claims_one_open_idx
  on public.dual_workspace_faucet_claims (workspace_id)
  where state in ('dispatched', 'uncertain');

create index if not exists dual_workspace_faucet_claims_workspace_idx
  on public.dual_workspace_faucet_claims (workspace_id, dispatched_at desc);
