-- A second submission of an unsettled source PDF can resume the original
-- issuance even if its browser never received the canonical request ID.
create table public.signudoc_document_request_aliases (
  workspace_id text not null,
  request_id uuid not null,
  canonical_request_id uuid not null check (canonical_request_id <> request_id),
  submission_sha256 text not null check (submission_sha256 ~ '^[0-9a-f]{64}$'),
  primary key (workspace_id, request_id),
  foreign key (workspace_id, canonical_request_id)
    references public.signudoc_demo_statements (workspace_id, request_id) on delete cascade
);

create index signudoc_document_request_alias_target
  on public.signudoc_document_request_aliases (workspace_id, canonical_request_id);

-- Only reservations made with the same-source check record that assurance.
-- Existing rows retain their original references and provider evidence.
alter table public.signudoc_demo_statements
  add column source_guarded boolean not null default false;

create index signudoc_document_source
  on public.signudoc_demo_statements (workspace_id, upload_sha256)
  where document_type is not null;
