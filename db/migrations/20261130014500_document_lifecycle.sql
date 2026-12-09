-- Earlier receipts used a mint-only template. Their original evidence remains
-- available, but only new documents are reserved against the lifecycle template.
alter table public.signudoc_demo_statements
  add column private_title text check (
    private_title is null or (document_type is not null and char_length(private_title) between 1 and 120)
  ),
  add column status_tracking boolean not null default false check (not status_tracking or document_type is not null),
  add constraint signudoc_issuance_workspace_reference unique (workspace_id, reference);

create function public.signudoc_keep_document_attributes() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'Private title and status tracking for a reserved PDF are immutable';
end;
$$;

create trigger signudoc_keep_document_attributes
  before update of private_title, status_tracking on public.signudoc_demo_statements
  for each row when (
    old.private_title is distinct from new.private_title or
    old.status_tracking is distinct from new.status_tracking
  )
  execute function public.signudoc_keep_document_attributes();

-- The journal indexes the exact Dual action and fences concurrent dispatch.
-- It has no authority to assert a terminal state without Dual readback.
create table public.signudoc_document_status_changes (
  workspace_id text not null,
  request_id uuid not null,
  reference text not null check (reference ~ '^SDOC-[A-F0-9]{20}$'),
  replacement_reference text check (replacement_reference ~ '^SDOC-[A-F0-9]{20}$' and replacement_reference <> reference),
  action text not null check (
    (action = 'replace' and replacement_reference is not null) or
    (action = 'withdraw' and replacement_reference is null)
  ),
  action_nonce bigint check (action_nonce between 0 and 9007199254740991),
  action_id text unique check (action_id ~ '^[0-9a-f]{24}$' and action_nonce is not null),
  not_applied boolean not null default false check (not not_applied or action_id is null),
  primary key (workspace_id, request_id),
  foreign key (workspace_id, reference) references public.signudoc_demo_statements (workspace_id, reference),
  foreign key (workspace_id, replacement_reference) references public.signudoc_demo_statements (workspace_id, reference)
);

create unique index signudoc_document_status_one_claim
  on public.signudoc_document_status_changes (reference) where not not_applied;

create function public.signudoc_keep_document_status_intent() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.workspace_id, new.request_id, new.reference, new.replacement_reference, new.action)
     is distinct from
     (old.workspace_id, old.request_id, old.reference, old.replacement_reference, old.action)
    or ((old.action_id is not null or old.not_applied) and new is distinct from old) then
    raise exception 'The recorded document status intent is immutable';
  end if;
  return new;
end;
$$;

create trigger signudoc_keep_document_status_intent
  before update on public.signudoc_document_status_changes for each row
  execute function public.signudoc_keep_document_status_intent();
