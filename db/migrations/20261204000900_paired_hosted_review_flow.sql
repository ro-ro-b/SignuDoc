alter table public.dual_workspace_mcp_oauth_requests
  add column hosted_review_flow_id uuid,
  add constraint dual_workspace_mcp_oauth_paired_review_check check (
    hosted_review_flow_id is null or (
      network = 'sandbox' and reviewer_receipt_job_id is null and decided_at is not null
      and scopes in (array['jobs:flow-buyer']::text[], array['jobs:flow-reviewer']::text[])
    )
  );

create unique index dual_workspace_mcp_oauth_paired_review_idx
  on public.dual_workspace_mcp_oauth_requests(hosted_review_flow_id, scopes)
  where hosted_review_flow_id is not null;

alter table public.dual_workspace_mcp_grants
  add column hosted_review_flow_id uuid,
  drop constraint dual_workspace_mcp_grants_scopes_check,
  add constraint dual_workspace_mcp_grants_scopes_check check (
    cardinality(scopes) between 1 and 11 and array_position(scopes, null) is null and
    scopes <@ array['workspace:read','agreements:prepare','workspace:operate','documents:issue','documents:manage','quotes:supply','jobs:dispatch','jobs:review','jobs:receipt','jobs:flow-buyer','jobs:flow-reviewer']::text[] and
    (not (scopes && array['jobs:dispatch','jobs:review']::text[]) or (
      network = 'sandbox' and audience_path = '/api/mcp/connect' and cardinality(scopes) = 2 and
      ('workspace:read' = any(scopes))
    )) and
    ((reviewer_receipt_job_id is not null) = ('jobs:receipt' = any(scopes))) and
    (reviewer_receipt_job_id is null or (
      network = 'sandbox' and audience_path = '/api/mcp/connect' and scopes = array['jobs:receipt']::text[]
    )) and
    ((hosted_review_flow_id is not null) = (scopes && array['jobs:flow-buyer','jobs:flow-reviewer']::text[])) and
    (hosted_review_flow_id is null or (
      network = 'sandbox' and audience_path = '/api/mcp/connect' and reviewer_receipt_job_id is null
      and scopes in (array['jobs:flow-buyer']::text[], array['jobs:flow-reviewer']::text[])
    ))
  );

create unique index dual_workspace_mcp_grants_paired_review_idx
  on public.dual_workspace_mcp_grants(hosted_review_flow_id, scopes)
  where hosted_review_flow_id is not null;
