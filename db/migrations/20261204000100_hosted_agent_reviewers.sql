-- Hosted reviewer permissions exist only on a Sandbox OAuth connection.
alter table public.dual_workspace_mcp_grants
  drop constraint dual_workspace_mcp_grants_scopes_check,
  add constraint dual_workspace_mcp_grants_scopes_check check (
    cardinality(scopes) between 1 and 8 and array_position(scopes, null) is null and
    scopes <@ array['workspace:read','agreements:prepare','workspace:operate','documents:issue','documents:manage','quotes:supply','jobs:dispatch','jobs:review']::text[] and
    (not (scopes && array['jobs:dispatch','jobs:review']::text[]) or (
      network = 'sandbox' and audience_path = '/api/mcp/connect' and cardinality(scopes) = 2 and
      ('workspace:read' = any(scopes))
    ))
  );

-- A hosted job is born reserved for its assigned signing key. The room row
-- enforces that reservation while the existing seller protocol claims it.
alter table public.private_agent_jobs
  add column hosted_reviewer_key text,
  add constraint private_agent_jobs_hosted_reviewer_check check (
    hosted_reviewer_key is null or (
      brief->>'pricing' = 'unpaid' and brief ? 'workflow' and
      (seller_key is null or seller_key = hosted_reviewer_key)
    )
  );

-- Grant references survive logout/deletion to preserve the exact historical
-- assignment. Every action must separately confirm the reviewer grant is live.
create table public.hosted_agent_review_assignments (
  job_id uuid primary key references public.private_agent_jobs(job_id) on delete cascade,
  buyer_grant_id uuid not null,
  reviewer_grant_id uuid not null check (reviewer_grant_id <> buyer_grant_id),
  seal_key_id text not null,
  sealed_signing_key bytea not null,
  assigned_at bigint not null
);
create index hosted_agent_review_assignments_reviewer_idx
  on public.hosted_agent_review_assignments(reviewer_grant_id, assigned_at desc, job_id);
alter table public.hosted_agent_review_assignments enable row level security;
