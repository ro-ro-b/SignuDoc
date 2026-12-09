-- Keep each reviewed operation even after either envelope's private retention period.
CREATE TABLE dual_contract_successors (
  workspace_id text NOT NULL REFERENCES dual_workspaces(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  predecessor_id text NOT NULL,
  envelope_id text NOT NULL UNIQUE CHECK (envelope_id <> predecessor_id),
  pointer text NOT NULL,
  draft_sha256 text NOT NULL CHECK (draft_sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (workspace_id, request_id)
);
CREATE INDEX dual_contract_successors_predecessor ON dual_contract_successors(workspace_id, predecessor_id);

CREATE FUNCTION dual_contract_successor_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected text;
BEGIN
  SELECT pointer INTO expected FROM dual_contract_successors WHERE envelope_id = NEW.envelope_id;
  IF (convert_from(NEW.manifest,'UTF8')::jsonb ->> 'predecessor') IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Agreement must carry the reviewed predecessor';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dual_contract_successor_guard BEFORE INSERT ON dual_tenant_agreements
  FOR EACH ROW EXECUTE FUNCTION dual_contract_successor_guard();

-- Older correction handlers cannot reissue a successor without its predecessor.
CREATE FUNCTION dual_contract_successor_correction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.correction_position IS NOT NULL AND EXISTS (
    SELECT 1 FROM dual_contract_successors WHERE envelope_id = NEW.envelope_id
  ) THEN RAISE EXCEPTION 'Review a new contract successor before changing the recipients'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dual_contract_successor_correction_guard BEFORE INSERT OR UPDATE ON dual_tenant_withdrawals
  FOR EACH ROW EXECUTE FUNCTION dual_contract_successor_correction_guard();
