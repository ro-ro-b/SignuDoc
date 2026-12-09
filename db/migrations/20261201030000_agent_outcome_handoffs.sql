-- Source documents live in private revisions. A receiver gets only the approved action draft.
create table public.agent_outcome_cases (
  id uuid primary key,
  workspace_id text not null references public.dual_workspaces(id) on delete cascade,
  wallet_id text not null,
  organization_id text not null
);
create index agent_outcome_workspace_idx on public.agent_outcome_cases(workspace_id);
create table public.agent_outcome_versions (
  case_id uuid not null references public.agent_outcome_cases(id) on delete cascade,
  version integer not null check (version > 0),
  request_id uuid not null,
  input jsonb not null,
  analysis jsonb not null,
  created_at timestamptz not null default now(),
  primary key(case_id,version),
  unique(case_id,request_id)
);
-- An issuer publishes its connection code only after live owner proof.
create table public.agent_outcome_issuers (
  workspace_id text primary key references public.dual_workspaces(id) on delete cascade,
  code uuid unique not null,
  identity jsonb not null,
  name text not null,
  template_claimed boolean not null default false,
  template_id text
);
create table public.agent_receiving_desks (
  id uuid primary key,
  workspace_id text unique not null references public.dual_workspaces(id) on delete cascade,
  name text not null,
  identity jsonb not null
);
create table public.agent_receiving_permissions (
  id uuid primary key,
  desk_id uuid not null references public.agent_receiving_desks(id) on delete cascade,
  issuer_id text not null references public.agent_outcome_issuers(workspace_id) on delete cascade,
  issuer_identity jsonb not null,
  action text not null,
  revoked_at timestamptz
);
create unique index agent_receiving_active_permission_idx on public.agent_receiving_permissions(desk_id,issuer_id,action) where revoked_at is null;
create table public.agent_outcome_approvals (
  id uuid primary key,
  case_id uuid not null,
  version integer not null,
  permission_id uuid not null references public.agent_receiving_permissions(id),
  approval jsonb not null,
  deliverable jsonb not null,
  progress jsonb not null default '{}'::jsonb,
  confirmation jsonb,
  foreign key(case_id,version) references public.agent_outcome_versions(case_id,version) on delete cascade,
  unique(case_id,version)
);
create table public.agent_receiving_requests (
  id uuid primary key,
  ordinal bigint generated always as identity unique,
  desk_id uuid not null references public.agent_receiving_desks(id) on delete cascade,
  approval_id uuid not null unique,
  permission_id uuid not null references public.agent_receiving_permissions(id),
  binding_digest text not null,
  action text not null,
  deliverable jsonb not null,
  receipt jsonb not null,
  created_at timestamptz not null default now()
);
create index agent_receiving_request_desk_idx on public.agent_receiving_requests(desk_id,ordinal desc);
