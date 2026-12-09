-- The owner submits one immutable draft intent. Its assigned grant, template
-- version and resulting envelope remain attributable after any is removed.
create table public.signudoc_agent_draft_requests (
  workspace_id text not null references public.dual_workspaces(id) on delete cascade,
  request_id uuid not null,
  origin text not null,
  network text not null check (network in ('sandbox', 'mainnet')),
  intent_hash text not null check (intent_hash ~ '^[0-9a-f]{64}$'),
  grant_id uuid not null,
  grant_name text not null,
  template_id text not null,
  template_name text not null,
  source_envelope_id text,
  template_sha256 text not null check (template_sha256 ~ '^[0-9a-f]{64}$'),
  title text not null,
  note text,
  guests jsonb,
  routing_value integer check (routing_value between 0 and 999999999),
  created_at bigint not null,
  fulfilled_at bigint,
  envelope_id text unique,
  failure_reason text,
  primary key (workspace_id, request_id),
  check (
    (failure_reason is null and fulfilled_at is null and envelope_id is null and guests is not null and jsonb_typeof(guests) = 'array')
    or (failure_reason is null and fulfilled_at is not null and envelope_id is not null and guests is null)
    or (failure_reason is not null and fulfilled_at is null and envelope_id is null and guests is null)
  )
);

create index signudoc_agent_draft_requests_owner_idx
  on public.signudoc_agent_draft_requests(workspace_id, origin, network, created_at desc);
create index signudoc_agent_draft_requests_pending_idx
  on public.signudoc_agent_draft_requests(workspace_id, grant_id, created_at, request_id)
  where envelope_id is null;
