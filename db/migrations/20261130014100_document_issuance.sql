-- Share the original issuance journal and recovery state with uploaded PDFs.
-- Already-reserved bank statements retain their original fields and references.
alter table public.signudoc_demo_statements
  add column document_type text,
  add column upload_sha256 text,
  alter column closing_balance_cents drop not null,
  drop constraint signudoc_demo_statements_reference_check,
  drop constraint signudoc_demo_statements_pdf_bytes_check,
  add constraint signudoc_issuance_kind_check check (
    (
      document_type is null and upload_sha256 is null and
      closing_balance_cents is not null and reference ~ '^WCD-[A-F0-9]{20}$' and
      octet_length(pdf_bytes) between 1 and 1048576
    ) or (
      document_type is not null and document_type in (
        'certificate', 'invoice', 'employment-letter', 'inspection-report', 'insurance-document', 'other'
      ) and upload_sha256 is not null and upload_sha256 ~ '^[0-9a-f]{64}$' and
      closing_balance_cents is null and reference ~ '^SDOC-[A-F0-9]{20}$' and
      octet_length(pdf_bytes) between 1 and 2162688
    )
  );

create or replace function public.signudoc_demo_statement_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.workspace_id, new.request_id, new.reference, new.closing_balance_cents, new.pdf_bytes,
      new.issuer_key, new.proof, new.fingerprint, new.created_at, new.document_type, new.upload_sha256)
    is distinct from
     (old.workspace_id, old.request_id, old.reference, old.closing_balance_cents, old.pdf_bytes,
      old.issuer_key, old.proof, old.fingerprint, old.created_at, old.document_type, old.upload_sha256)
    or (old.template_id is not null and new.template_id is distinct from old.template_id)
    or (old.action_id is not null and new.action_id is distinct from old.action_id)
    or (old.anchor is not null and new is distinct from old) then
    raise exception 'The recorded document issuance is immutable';
  end if;
  return new;
end;
$$;
