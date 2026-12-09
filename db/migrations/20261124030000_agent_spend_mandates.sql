-- Owner-set authority for governed agent briefs. This ledger never holds a merchant credential.
create table public.signudoc_agent_spend_mandates (
  id uuid primary key,
  workspace_id text not null,
  buyer_public_key text not null,
  limit_minor integer not null check (limit_minor > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  committed_minor integer not null default 0 check (committed_minor >= 0),
  status text not null default 'active' check (status in ('active','revoked')),
  created_at timestamptz not null default now(), revoked_at timestamptz,
  check ((status='active' and revoked_at is null) or (status='revoked' and revoked_at is not null))
);
create index signudoc_agent_spend_mandates_workspace on signudoc_agent_spend_mandates(workspace_id, created_at desc);
create unique index signudoc_agent_spend_one_active_per_workspace
  on signudoc_agent_spend_mandates(workspace_id) where status='active';
create table public.signudoc_agent_spend_commitments (
  id uuid primary key, authority_id uuid not null references signudoc_agent_spend_mandates(id),
  job_id uuid not null, offer_hash text not null, buyer_public_key text not null,
  amount_minor integer not null check (amount_minor > 0), currency text not null check (currency ~ '^[A-Z]{3}$'),
  idempotency_key text not null unique, state text not null default 'committed' check (state in ('committed','test_settled')),
  committed_at timestamptz not null default now(), delivery_acceptance_hash text, test_settled_at timestamptz,
  unique(authority_id,job_id), unique(authority_id,offer_hash),
  check ((state='committed' and test_settled_at is null and delivery_acceptance_hash is null) or (state='test_settled' and test_settled_at is not null and delivery_acceptance_hash is not null))
);
