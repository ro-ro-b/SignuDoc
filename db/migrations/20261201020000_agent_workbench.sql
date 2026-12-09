create table public.agent_work_cases (
  workspace_id text not null references public.dual_workspaces(id) on delete cascade,
  id uuid not null,
  owner_wallet_id text not null,
  organization_id text not null,
  primary key (workspace_id, id)
);

-- Each save retains the exact plan, observations and verdict the owner saw.
create table public.agent_work_case_revisions (
  workspace_id text not null,
  case_id uuid not null,
  version integer not null check (version > 0),
  request_id uuid not null,
  request_fingerprint text not null,
  plan jsonb not null check (jsonb_typeof(plan) = 'object'),
  facts jsonb not null check (jsonb_typeof(facts) = 'array'),
  result jsonb not null check (jsonb_typeof(result) = 'object'),
  created_at timestamptz not null default now(),
  primary key (workspace_id, case_id, version),
  unique (workspace_id, request_id),
  foreign key (workspace_id, case_id) references public.agent_work_cases(workspace_id, id) on delete cascade
);
