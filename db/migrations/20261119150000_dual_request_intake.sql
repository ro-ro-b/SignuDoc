CREATE TABLE dual_intake_forms (
  id uuid PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES dual_workspaces(id) ON DELETE CASCADE,
  template_id text NOT NULL,
  template_sha256 text NOT NULL,
  title text NOT NULL,
  public_token text NOT NULL UNIQUE,
  organization_id text NOT NULL,
  owner_address text NOT NULL,
  request_key uuid NOT NULL,
  expires_at bigint NOT NULL,
  created_at bigint NOT NULL,
  revoke_requested boolean NOT NULL DEFAULT false,
  UNIQUE (workspace_id, request_key)
);

CREATE TABLE dual_intake_requests (
  id uuid PRIMARY KEY,
  form_id uuid NOT NULL REFERENCES dual_intake_forms(id) ON DELETE CASCADE,
  request_key uuid NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  application text NOT NULL,
  salt text NOT NULL,
  created_at bigint NOT NULL,
  UNIQUE (form_id, request_key)
);

CREATE TABLE dual_intake_actions (
  grant_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('grant', 'exercise', 'revoke')),
  snapshot jsonb NOT NULL,
  actor text NOT NULL,
  template_claimed boolean NOT NULL DEFAULT false,
  template_id text,
  nonce bigint,
  action_id text,
  receipt jsonb,
  PRIMARY KEY (grant_id, kind)
);

-- Keep the claim when a reviewed draft is deleted. A replay of the same
-- request must never create another agreement.
CREATE TABLE dual_intake_drafts (
  request_id uuid PRIMARY KEY REFERENCES dual_intake_requests(id) ON DELETE CASCADE,
  envelope_id text NOT NULL UNIQUE,
  origin jsonb NOT NULL,
  draft_sha256 text NOT NULL
);

-- A release predating intake cannot issue a source-linked draft.
CREATE FUNCTION dual_intake_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  expected jsonb;
BEGIN
  SELECT origin INTO expected FROM dual_intake_drafts WHERE envelope_id = NEW.envelope_id;
  IF expected IS NOT NULL AND (convert_from(NEW.manifest, 'UTF8')::jsonb -> 'intake') IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'This agreement must commit its exact intake acceptance';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER dual_intake_guard BEFORE INSERT ON dual_tenant_agreements
  FOR EACH ROW EXECUTE FUNCTION dual_intake_guard();
