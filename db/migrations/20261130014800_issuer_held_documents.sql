-- An issuer-held document retains its signed digest without storing a PDF.
-- Existing statements and hosted documents keep their original bytes.
alter table public.signudoc_demo_statements
  add column issuer_held boolean not null default false,
  alter column pdf_bytes drop not null,
  add constraint signudoc_issuer_held_document_check check (
    issuer_held = (pdf_bytes is null) and (
      not issuer_held or (
        document_type is not null and
        proof->>'fileSha256' is not distinct from upload_sha256
      )
    )
  );

create or replace function public.signudoc_demo_statement_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.workspace_id, new.request_id, new.reference, new.closing_balance_cents, new.pdf_bytes,
      new.issuer_key, new.proof, new.fingerprint, new.created_at, new.document_type,
      new.upload_sha256, new.issuer_held)
    is distinct from
     (old.workspace_id, old.request_id, old.reference, old.closing_balance_cents, old.pdf_bytes,
      old.issuer_key, old.proof, old.fingerprint, old.created_at, old.document_type,
      old.upload_sha256, old.issuer_held)
    or (old.template_id is not null and new.template_id is distinct from old.template_id)
    or (old.action_id is not null and new.action_id is distinct from old.action_id)
    or (old.anchor is not null and new is distinct from old) then
    raise exception 'The recorded document issuance is immutable';
  end if;
  return new;
end;
$$;

drop index public.signudoc_document_source;
create index signudoc_document_source
  on public.signudoc_demo_statements (workspace_id, upload_sha256, issuer_held)
  where document_type is not null;
