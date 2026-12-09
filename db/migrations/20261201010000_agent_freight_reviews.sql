-- Owner-private freight review input and retained outcomes. The input remains
-- fixed. New revisions store only their effective rate table and own outcome.
create table public.agent_review_batches (
  id uuid primary key,
  ordinal bigint generated always as identity unique,
  workspace_id text not null references public.dual_workspaces(id) on delete cascade,
  owner_wallet_id text not null,
  organization_id text not null,
  carrier_key text not null,
  original_batch jsonb not null
    check (jsonb_typeof(original_batch) = 'object' and original_batch->>'source' is not distinct from 'imported'),
  created_at timestamptz not null
);

create index agent_review_batch_scope_idx on public.agent_review_batches
  (workspace_id, owner_wallet_id, organization_id, carrier_key, ordinal desc);

create table public.agent_review_revisions (
  batch_id uuid not null references public.agent_review_batches(id) on delete cascade,
  version integer not null check (version > 0),
  effective_rates jsonb not null check (jsonb_typeof(effective_rates) = 'array'),
  outcome jsonb not null check (jsonb_typeof(outcome) = 'object'),
  correction jsonb,
  restored_from_version integer,
  created_at timestamptz not null,
  primary key (batch_id, version),
  foreign key (batch_id, restored_from_version)
    references public.agent_review_revisions (batch_id, version),
  check ((version = 1 and correction is null and restored_from_version is null)
    or (version > 1 and (correction is null) <> (restored_from_version is null))),
  check (restored_from_version is null or restored_from_version = version - 2)
);

-- Adopting a standing rule leaves the approved batch revision unchanged.
create table public.agent_review_rules (
  source_batch_id uuid not null,
  source_version integer not null,
  rate_key text not null,
  ordinal bigint generated always as identity unique,
  created_at timestamptz not null,
  disabled_at timestamptz,
  primary key (source_batch_id, source_version),
  foreign key (source_batch_id, source_version)
    references public.agent_review_revisions (batch_id, version) on delete cascade
);

create table public.agent_review_watches (
  id uuid primary key,
  workspace_id text not null references public.dual_workspaces(id) on delete cascade,
  owner_wallet_id text not null,
  organization_id text not null,
  carrier_key text not null,
  carrier text not null,
  version integer not null check (version > 0),
  status text not null check (status in ('active', 'paused', 'disabled')),
  threshold_cents bigint not null check (threshold_cents >= 0),
  budget_cents bigint not null check (budget_cents >= 0),
  last_batch_ordinal bigint not null check (last_batch_ordinal >= 0),
  last_dispute_cents bigint check (last_dispute_cents >= 0),
  next_run_at timestamptz,
  unique (workspace_id, owner_wallet_id, organization_id, carrier_key),
  check ((status = 'active') = (next_run_at is not null))
);

create index agent_review_due_watch_idx on public.agent_review_watches
  (next_run_at, id) where status = 'active';

create table public.agent_review_watch_runs (
  watch_id uuid not null references public.agent_review_watches(id) on delete cascade,
  scheduled_for timestamptz not null,
  result jsonb not null check (jsonb_typeof(result) = 'object'),
  primary key (watch_id, scheduled_for)
);

-- A durable retry binds one request ID to the exact committed command.
-- Reviews are replayed by reference to their immutable accepted revision.
create table public.agent_review_requests (
  workspace_id text not null references public.dual_workspaces(id) on delete cascade,
  owner_wallet_id text not null,
  organization_id text not null,
  request_id uuid not null,
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  result jsonb not null check (jsonb_typeof(result) = 'object'),
  primary key (workspace_id, owner_wallet_id, organization_id, request_id)
);
