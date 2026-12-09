-- The sole issuer before this migration used this Sandbox wallet. Keep the
-- default for legacy statements and for a rollback to the previous app.
alter table public.signudoc_demo_statements
  add column publishing_wallet text not null default '0xb640a563bb2c436daf2401485e17223c1dd36e87'
  check (publishing_wallet ~ '^0x[0-9a-f]{40}$');

create function public.signudoc_keep_publishing_wallet() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'The issuing wallet for a reserved PDF is immutable';
end;
$$;

create trigger signudoc_keep_publishing_wallet
  before update of publishing_wallet on public.signudoc_demo_statements
  for each row when (old.publishing_wallet is distinct from new.publishing_wallet)
  execute function public.signudoc_keep_publishing_wallet();

-- A reviewed bank can issue an uploaded statement under its own registered
-- name. WCD references remain exclusive to the original fictional generator.
alter table public.signudoc_demo_statements
  drop constraint signudoc_issuance_kind_check,
  add constraint signudoc_issuance_kind_check check (
    (
      document_type is null and upload_sha256 is null and
      closing_balance_cents is not null and reference ~ '^WCD-[A-F0-9]{20}$' and
      octet_length(pdf_bytes) between 1 and 1048576
    ) or (
      document_type is not null and document_type in (
        'certificate', 'invoice', 'employment-letter', 'inspection-report', 'insurance-document', 'other', 'bank-statement'
      ) and upload_sha256 is not null and upload_sha256 ~ '^[0-9a-f]{64}$' and
      closing_balance_cents is null and reference ~ '^SDOC-[A-F0-9]{20}$' and
      octet_length(pdf_bytes) between 1 and 2162688
    )
  );
