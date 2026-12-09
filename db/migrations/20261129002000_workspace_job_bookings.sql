-- Private operational handoffs retain the receipt and amount reviewed for each
-- booking. A new approval creates a new booking row after a human review.
CREATE TABLE workspace_job_bookings (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES dual_workspaces(id) ON DELETE CASCADE,
  root_envelope_id text NOT NULL REFERENCES envelopes(id) ON DELETE CASCADE,
  approval_envelope_id text NOT NULL REFERENCES envelopes(id) ON DELETE CASCADE,
  approval_fingerprint text NOT NULL CHECK (approval_fingerprint ~ '^[0-9a-f]{64}$'),
  quote_id text NOT NULL,
  revision text NOT NULL,
  total text NOT NULL,
  receipt jsonb NOT NULL CHECK (jsonb_typeof(receipt) = 'object'),
  visit_date date NOT NULL,
  visit_time text CHECK (visit_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  site text NOT NULL CHECK (char_length(site) BETWEEN 1 AND 240),
  assignee text NOT NULL CHECK (char_length(assignee) BETWEEN 1 AND 120),
  booked_at bigint NOT NULL,
  dispatched_at bigint,
  dispatch_checked_at bigint,
  invoice_drafted_at bigint,
  invoice_checked_at bigint,
  CHECK ((dispatched_at IS NULL) = (dispatch_checked_at IS NULL)),
  CHECK ((invoice_drafted_at IS NULL) = (invoice_checked_at IS NULL)),
  UNIQUE (workspace_id, root_envelope_id, approval_fingerprint)
);
CREATE INDEX workspace_job_bookings_root ON workspace_job_bookings(workspace_id, root_envelope_id, sequence DESC);

-- Use the same family lock when an amendment or renewal is linked and when
-- the owner acts on existing approval. An unsigned successor can appear only
-- before the approval check or after the booking commits.
CREATE FUNCTION workspace_job_lock_successor_family() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE family_root text;
BEGIN
  WITH RECURSIVE lineage(id) AS (
    SELECT NEW.predecessor_id
    UNION
    SELECT s.predecessor_id FROM dual_contract_successors s
      JOIN lineage l ON s.envelope_id=l.id
      WHERE s.workspace_id=NEW.workspace_id
  )
  SELECT l.id INTO family_root
  FROM lineage l
  WHERE NOT EXISTS (
    SELECT 1 FROM dual_contract_successors s
    WHERE s.workspace_id=NEW.workspace_id AND s.envelope_id=l.id
  );
  IF family_root IS NULL THEN
    RAISE EXCEPTION 'The agreement family has no root';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('workspace-job:' || NEW.workspace_id || ':' || family_root, 0));
  RETURN NEW;
END;
$$;

CREATE TRIGGER workspace_job_lock_successor_family
  BEFORE INSERT ON dual_contract_successors
  FOR EACH ROW EXECUTE FUNCTION workspace_job_lock_successor_family();
