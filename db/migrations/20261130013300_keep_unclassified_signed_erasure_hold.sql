-- A permanent ambiguity flag for workspaces that erased signed evidence
-- without a verified retained record. The row holds only an opaque workspace
-- reference and follows the workspace's own deletion.
CREATE TABLE workspace_job_unclassified_signed_erasures (
  workspace_id text PRIMARY KEY REFERENCES dual_workspaces(id) ON DELETE CASCADE
);

CREATE FUNCTION workspace_job_envelope_has_signed(p_envelope public.envelopes)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (p_envelope).status='completed' OR (p_envelope).completed_at IS NOT NULL OR
    (p_envelope).signed_pdf_key IS NOT NULL OR (p_envelope).signed_pdf_sha256 IS NOT NULL OR
    (p_envelope).revision_key IS NOT NULL OR (p_envelope).revision_sha256 IS NOT NULL OR
    EXISTS (
      SELECT 1 FROM dual_tenant_agreements a
      WHERE a.envelope_id=(p_envelope).id
        AND a.workspace_id=(p_envelope).workspace_id
        AND (a.completion_released_at IS NOT NULL OR a.first_evidence IS NOT NULL OR a.second_evidence IS NOT NULL)
    ) OR EXISTS (
      SELECT 1 FROM signers s WHERE s.envelope_id=(p_envelope).id
        AND (s.signed_at IS NOT NULL OR s.status='signed')
    ) OR EXISTS (
      SELECT 1 FROM audit_events a WHERE a.envelope_id=(p_envelope).id AND a.event IN ('signed','completed')
    ) OR EXISTS (
      SELECT 1 FROM dual_tenant_signer_evidence s WHERE s.envelope_id=(p_envelope).id
    ) OR EXISTS (
      SELECT 1 FROM dual_tenant_writes w WHERE w.envelope_id=(p_envelope).id AND w.settled='confirmed'
        AND (w.step IN ('first_signed','second_signed','completed') OR left(w.step, 7)='signed_')
    ),
    false
  );
$$;

CREATE FUNCTION workspace_job_keep_signed_erasure_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('workspace-job:' || OLD.workspace_id, 0));
  -- This fires before cascading signer, evidence and agreement deletion.
  IF workspace_job_envelope_has_signed(OLD) AND NOT EXISTS (
    SELECT 1 FROM dual_tenant_archived_records retained
    JOIN dual_tenant_agreements issued
      ON issued.envelope_id=retained.envelope_id AND issued.workspace_id=retained.workspace_id
    WHERE retained.envelope_id=OLD.id AND retained.workspace_id=OLD.workspace_id
      AND retained.business_ref=issued.business_ref
      AND retained.organization_id=issued.organization_id
      AND retained.template_id=issued.template_id AND retained.object_id=issued.object_id
      AND retained.completion_released_at=issued.completion_released_at
      AND retained.registration=issued.registration
      AND retained.registration_sha256=encode(sha256(convert_to(issued.registration, 'UTF8')), 'hex')
  ) THEN
    -- No hold is useful if a parent operation also removed the workspace.
    INSERT INTO workspace_job_unclassified_signed_erasures (workspace_id)
    SELECT id FROM dual_workspaces WHERE id=OLD.workspace_id
    ON CONFLICT (workspace_id) DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER workspace_job_hold_erased_signed_envelope
  BEFORE DELETE ON envelopes
  FOR EACH ROW WHEN (OLD.workspace_id IS NOT NULL)
  EXECUTE FUNCTION workspace_job_keep_signed_erasure_hold();
