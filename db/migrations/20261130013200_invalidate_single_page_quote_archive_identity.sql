-- An earlier classifier read standard references only on the first page and
-- did not normalize split references. Its digests cannot rule out a reissue.
-- Private sources are already gone; keep those records explicitly unknown.
UPDATE dual_tenant_archived_records
  SET job_quote_identity_recorded=false, job_quote_reference_sha256=NULL
  WHERE job_quote_identity_recorded;
