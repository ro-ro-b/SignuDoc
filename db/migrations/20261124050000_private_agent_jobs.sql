-- Private workspace jobs and participant-only file bytes. The public pilot
-- and its verification endpoints have no relationship to these tables.
create table private_agent_jobs (
  job_id uuid primary key,
  workspace_id text not null references dual_workspaces(id) on delete cascade,
  brief jsonb not null,
  invite_nonce uuid not null,
  seller_key text,
  status text not null default 'requested'
    check (status in ('requested','quoted','working','delivered','correction_requested','accepted')),
  version integer not null default 0 check (version >= 0),
  latest_quote_id uuid,
  latest_delivery_id uuid,
  created_at bigint not null,
  updated_at bigint not null
);
create index private_agent_jobs_workspace_idx on private_agent_jobs(workspace_id, updated_at desc);
create table private_agent_job_events (
  job_id uuid not null references private_agent_jobs(job_id) on delete cascade,
  version integer not null,
  request_id uuid not null,
  actor text not null check (actor in ('buyer','seller','policy')),
  kind text not null,
  body jsonb not null,
  request_hash text not null,
  seller_proof jsonb,
  created_at bigint not null,
  primary key(job_id, version),
  unique(job_id, request_id)
);
create table private_agent_job_files (
  job_id uuid not null,
  delivery_id uuid not null,
  filename text not null,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  contents bytea not null check (octet_length(contents) between 1 and 2097152),
  primary key(job_id, delivery_id),
  foreign key(job_id, delivery_id) references private_agent_job_events(job_id, request_id) on delete cascade
);

-- Managed Postgres installations may expose "public" through a data API.
-- Only the server's database owner/service connection may access these rows.
alter table private_agent_jobs enable row level security;
alter table private_agent_job_events enable row level security;
alter table private_agent_job_files enable row level security;
