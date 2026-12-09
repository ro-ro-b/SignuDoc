-- One immutable acceptance per workspace/run/job. All claims commit BEFORE
-- network dispatch; uncertainty can only be resolved from native readback.
create table public.dual_agent_pilot_jobs (
  workspace_id text not null,
  run_id text not null,
  catalogue_job_id text not null check (catalogue_job_id in ('catalogue-100','museum-attribution')),
  organization_id text not null,
  owner_address text not null,
  input jsonb not null check (jsonb_typeof(input) = 'object'),
  template_name text not null,
  template_dispatched boolean not null default false,
  template_id text,
  nonce bigint check (nonce >= 0 and nonce <= 9007199254740991),
  action_id text,
  receipt jsonb,
  attempts jsonb not null default '[]'::jsonb,
  created_at bigint not null,
  updated_at bigint not null,
  primary key (workspace_id, run_id, catalogue_job_id),
  unique (organization_id, template_name),
  check (action_id is null or nonce is not null),
  check (receipt is null or (action_id is not null and template_id is not null))
);
