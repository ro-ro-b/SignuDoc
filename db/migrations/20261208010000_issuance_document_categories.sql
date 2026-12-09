-- Extend the signed categories while keeping the legacy bank statement,
-- stored PDF, and issuer-held original constraints.
alter table public.signudoc_demo_statements
  drop constraint signudoc_issuance_kind_check,
  add constraint signudoc_issuance_kind_check check (
    (
      document_type is null and upload_sha256 is null and
      closing_balance_cents is not null and reference ~ '^WCD-[A-F0-9]{20}$' and
      octet_length(pdf_bytes) between 1 and 1048576
    ) or (
      document_type is not null and document_type in (
        'certificate', 'invoice', 'employment-letter', 'inspection-report',
        'insurance-document', 'other', 'bank-statement', 'student-transcript',
        'artwork-approval', 'rental-condition', 'construction-inspection',
        'image-licence', 'insurance-claim', 'product-recall', 'art-certificate'
      ) and upload_sha256 is not null and upload_sha256 ~ '^[0-9a-f]{64}$' and
      closing_balance_cents is null and reference ~ '^SDOC-[A-F0-9]{20}$' and
      (issuer_held or octet_length(pdf_bytes) between 1 and 2162688)
    )
  );
