-- Signed fictional briefs published explicitly to the agent Sandbox.
create table public.signudoc_agent_briefs (
  job_id uuid primary key,
  events jsonb not null check (jsonb_typeof(events) = 'array' and jsonb_array_length(events) >= 1),
  updated_at timestamptz not null default now()
);
create index signudoc_agent_briefs_recent on public.signudoc_agent_briefs (updated_at desc, job_id);
