CREATE TABLE dual_integration_grants (
  id uuid PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES dual_workspaces(id) ON DELETE CASCADE,
  organization_id text NOT NULL,
  owner_address text NOT NULL,
  template_id text NOT NULL,
  template_sha256 text NOT NULL,
  origin text NOT NULL,
  credential_sha256 text NOT NULL UNIQUE,
  request_key uuid NOT NULL,
  expires_at bigint NOT NULL,
  created_at bigint NOT NULL,
  revoke_requested boolean NOT NULL DEFAULT false,
  UNIQUE(workspace_id,request_key)
);
CREATE TABLE dual_integration_actions (LIKE dual_intake_actions INCLUDING ALL);
CREATE TABLE dual_integration_drafts (
  grant_id uuid NOT NULL REFERENCES dual_integration_grants(id) ON DELETE CASCADE,
  request_key uuid NOT NULL,
  request_sha256 text NOT NULL,
  envelope_id text NOT NULL UNIQUE,
  draft_sha256 text NOT NULL,
  origin jsonb NOT NULL,
  PRIMARY KEY(grant_id,request_key)
);
CREATE TABLE dual_integration_tickets (
  id uuid PRIMARY KEY,
  envelope_id text NOT NULL REFERENCES dual_integration_drafts(envelope_id) ON DELETE CASCADE,
  invitation_sha256 text NOT NULL,
  ticket_sha256 text NOT NULL UNIQUE,
  expires_at bigint NOT NULL,
  session_id uuid UNIQUE,
  session_sha256 text,
  session_expires_at bigint,
  email_verified boolean NOT NULL DEFAULT false
);

CREATE FUNCTION dual_integration_issuance_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected jsonb;
BEGIN
  SELECT origin INTO expected FROM dual_integration_drafts WHERE envelope_id=NEW.envelope_id;
  IF expected IS NOT NULL AND (convert_from(NEW.manifest,'UTF8')::jsonb->'integration') IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'The integration policy must be included in the issued manifest';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dual_integration_issuance_guard BEFORE INSERT ON dual_tenant_agreements
  FOR EACH ROW EXECUTE FUNCTION dual_integration_issuance_guard();
