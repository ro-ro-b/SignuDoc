alter table public.dual_workspace_mcp_oauth_requests
  add column reviewer_receipt_job_id uuid;

alter table public.dual_workspace_mcp_grants
  add column reviewer_receipt_job_id uuid,
  drop constraint dual_workspace_mcp_grants_scopes_check,
  add constraint dual_workspace_mcp_grants_scopes_check check (
    cardinality(scopes) between 1 and 9 and array_position(scopes, null) is null and
    scopes <@ array['workspace:read','agreements:prepare','workspace:operate','documents:issue','documents:manage','quotes:supply','jobs:dispatch','jobs:review','jobs:receipt']::text[] and
    (not (scopes && array['jobs:dispatch','jobs:review']::text[]) or (
      network = 'sandbox' and audience_path = '/api/mcp/connect' and cardinality(scopes) = 2 and
      ('workspace:read' = any(scopes))
    )) and
    ((reviewer_receipt_job_id is not null) = ('jobs:receipt' = any(scopes))) and
    (reviewer_receipt_job_id is null or (
      network = 'sandbox' and audience_path = '/api/mcp/connect' and scopes = array['jobs:receipt']::text[]
    ))
  );
