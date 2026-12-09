-- Archives for completed agreements and resumable private file cleanup.
-- A separately recorded Dual policy authorizes any removal.

-- dual_tenant_archived_records: the published record of a completed
-- workspace agreement whose documents and private data the period removed.
-- `registration` is dual_tenant_agreements.registration copied byte for byte
-- in the transaction that deletes the envelope (whose foreign key cascades to
-- the agreement), so the verifier serves exactly the same record at the same
-- reference. Never written for an agreement that was not published.
--
-- dual_workspace_storage_cleanup: stored files of agreements the period
-- deleted, enqueued in that same transaction and removed from storage after
-- it commits. A row goes once its file is gone; a failed removal stays, with
-- its attempts and problem, and is tried again on the next run.

create table if not exists public.dual_tenant_archived_records (
  business_ref text primary key check (business_ref ~ '^SDT-[0-9A-Z]{12}$'),
  envelope_id text not null unique,
  workspace_id text not null
    references public.dual_workspaces(id) on delete restrict,
  organization_id text not null check (organization_id ~ '^[0-9a-f]{24}$'),
  template_id text check (template_id is null or template_id ~ '^[0-9a-f]{24}$'),
  object_id text check (object_id is null or object_id ~ '^[0-9a-f]{24}$'),
  registration text not null check (length(registration) > 0),
  registration_sha256 text not null
    check (registration_sha256 ~ '^[0-9a-f]{64}$'),
  completion_released_at bigint not null,
  archived_at bigint not null,
  retention_policy_object_id text not null check (retention_policy_object_id ~ '^[0-9a-f]{24}$'),
  retention_policy_action_id text not null,
  retention_policy_revision integer not null check (retention_policy_revision > 0),
  retention_policy_checked_at bigint not null
);

create index if not exists dual_tenant_archived_records_released_idx
  on public.dual_tenant_archived_records (completion_released_at, business_ref);

create index if not exists dual_tenant_archived_records_workspace_idx
  on public.dual_tenant_archived_records (workspace_id, archived_at desc);

create table if not exists public.dual_workspace_storage_cleanup (
  storage_key text primary key check (length(storage_key) > 0),
  workspace_id text not null
    references public.dual_workspaces(id) on delete restrict,
  envelope_id text not null,
  attempts integer not null default 0 check (attempts >= 0),
  last_problem text,
  created_at bigint not null,
  updated_at bigint not null
);

create index if not exists dual_workspace_storage_cleanup_queue_idx
  on public.dual_workspace_storage_cleanup (updated_at, storage_key);
