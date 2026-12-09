-- Capture archive classification only when retention has validated the source
-- PDF. Reset any observations made by the earlier title-only rollout.
DROP TRIGGER workspace_job_capture_archive_quote_identity ON dual_tenant_archived_records;
DROP FUNCTION workspace_job_archive_quote_identity();
UPDATE dual_tenant_archived_records
  SET job_quote_identity_recorded=false, job_quote_reference_sha256=NULL
  WHERE job_quote_identity_recorded;
