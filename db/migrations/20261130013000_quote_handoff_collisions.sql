-- A separate workspace root can become a plausible reissue when its first
-- signer finishes. Serialize that transition with a job decision, just as
-- the earlier migration serializes adding a linked successor.
CREATE FUNCTION workspace_job_lock_signer_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE job_workspace text;
BEGIN
  SELECT workspace_id INTO job_workspace FROM envelopes WHERE id=NEW.envelope_id;
  IF job_workspace IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('workspace-job:' || job_workspace, 0));
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER workspace_job_lock_signed_party
  BEFORE INSERT OR UPDATE OF signed_at ON signers
  FOR EACH ROW WHEN (NEW.signed_at IS NOT NULL)
  EXECUTE FUNCTION workspace_job_lock_signer_evidence();

-- Covers old imports and direct completion paths, as well as changes that
-- can move a retained root into the set of quote-number candidates.
CREATE TRIGGER workspace_job_lock_signed_envelope
  BEFORE INSERT OR UPDATE OF status, title, completed_at, signed_pdf_key, signed_pdf_sha256, revision_key, revision_sha256 ON envelopes
  FOR EACH ROW WHEN (
    NEW.workspace_id IS NOT NULL AND
    (NEW.status IN ('completed', 'declined', 'voided') OR NEW.completed_at IS NOT NULL OR
     NEW.signed_pdf_key IS NOT NULL OR NEW.signed_pdf_sha256 IS NOT NULL OR
     NEW.revision_key IS NOT NULL OR NEW.revision_sha256 IS NOT NULL)
  )
  EXECUTE FUNCTION workspace_job_lock_quote_changes();

CREATE TRIGGER workspace_job_lock_signed_archive
  BEFORE INSERT ON dual_tenant_archived_records
  FOR EACH ROW EXECUTE FUNCTION workspace_job_lock_quote_changes();

-- Mirror the quote title forms the workspace can open. The source PDF must
-- independently name the same reference before a live candidate can clear.
CREATE FUNCTION workspace_job_quote_reference(title text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  WITH known_ids AS (
    SELECT DISTINCT match[1] AS id
    FROM regexp_matches(upper(title), '\m((?:QS|QT|QTE|QUOTE)-[0-9]+)\M', 'g') AS match
  )
  SELECT COALESCE(
    NULLIF(upper(btrim((regexp_match(btrim(title),
      '^(?:(?:Amendment|Renewal) · )*Quote ([^\n]{1,32}?) · .+$', 'i'))[1])), ''),
    (SELECT min(id) FROM known_ids HAVING count(*) = 1)
  );
$$;

CREATE FUNCTION workspace_job_quote_reference_hash(workspace_id text, quote_reference text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT encode(sha256(convert_to(workspace_id || chr(10) || quote_reference, 'UTF8')), 'hex');
$$;

CREATE INDEX workspace_job_signed_quote_candidates ON envelopes
  (workspace_id, workspace_job_quote_reference(title), id)
  WHERE workspace_id IS NOT NULL;

ALTER TABLE dual_tenant_archived_records
  ADD COLUMN job_quote_identity_recorded boolean NOT NULL DEFAULT false,
  ADD COLUMN job_quote_reference_sha256 text
    CHECK (job_quote_reference_sha256 ~ '^[0-9a-f]{64}$');

CREATE FUNCTION workspace_job_archive_quote_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE quote_title text;
BEGIN
  SELECT title INTO quote_title FROM envelopes
  WHERE id=NEW.envelope_id AND workspace_id=NEW.workspace_id;
  IF FOUND THEN
    NEW.job_quote_identity_recorded := true;
    NEW.job_quote_reference_sha256 := workspace_job_quote_reference_hash(
      NEW.workspace_id, workspace_job_quote_reference(quote_title)
    );
  END IF;
  RETURN NEW;
END;
$$;

-- Retain only a workspace-scoped digest of the reference, with no title or
-- parties. Older archived records keep the explicit unknown marker.
CREATE TRIGGER workspace_job_capture_archive_quote_identity
  BEFORE INSERT ON dual_tenant_archived_records
  FOR EACH ROW EXECUTE FUNCTION workspace_job_archive_quote_identity();

CREATE TRIGGER workspace_job_lock_quote_title
  BEFORE UPDATE OF title ON envelopes
  FOR EACH ROW WHEN (NEW.workspace_id IS NOT NULL AND NEW.title IS DISTINCT FROM OLD.title)
  EXECUTE FUNCTION workspace_job_lock_quote_changes();
