CREATE TABLE dual_tenant_closure_policies (
  envelope_id text PRIMARY KEY REFERENCES dual_tenant_agreements(envelope_id) ON DELETE CASCADE,
  id uuid NOT NULL UNIQUE, expires_at bigint NOT NULL, salt text NOT NULL,
  intent jsonb, held_at bigint, confirmed_at bigint, notice_claimed_at bigint
);
CREATE TABLE dual_tenant_closure_actions (
  grant_id uuid NOT NULL REFERENCES dual_tenant_closure_policies(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('grant','revoke')), actor text NOT NULL,
  snapshot jsonb NOT NULL, template_id text, template_claimed boolean NOT NULL DEFAULT false,
  nonce bigint, action_id text, receipt jsonb, PRIMARY KEY(grant_id,kind)
);

CREATE FUNCTION dual_tenant_closure_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id,NEW.envelope_id,NEW.expires_at,NEW.salt) IS DISTINCT FROM (OLD.id,OLD.envelope_id,OLD.expires_at,OLD.salt)
    OR (OLD.intent IS NOT NULL AND OLD.intent IS DISTINCT FROM NEW.intent)
    OR (OLD.confirmed_at IS NOT NULL AND OLD.confirmed_at IS DISTINCT FROM NEW.confirmed_at)
    OR (OLD.notice_claimed_at IS NOT NULL AND OLD.notice_claimed_at IS DISTINCT FROM NEW.notice_claimed_at) THEN
    RAISE EXCEPTION 'Closure policy and captured decision are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dual_tenant_closure_frozen BEFORE UPDATE ON dual_tenant_closure_policies
FOR EACH ROW EXECUTE FUNCTION dual_tenant_closure_frozen();

CREATE FUNCTION dual_tenant_closure_deadline() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE policy dual_tenant_closure_policies;
BEGIN
  SELECT * INTO policy FROM dual_tenant_closure_policies WHERE envelope_id=NEW.id;
  IF FOUND AND ((NEW.status IN ('sent','declined','completed') AND
    (NEW.expires_at IS DISTINCT FROM policy.expires_at OR NOT EXISTS
      (SELECT 1 FROM dual_tenant_closure_actions a WHERE a.grant_id=policy.id AND a.kind='grant' AND a.receipt IS NOT NULL)))
     OR (policy.intent IS NOT NULL AND NEW.status IS DISTINCT FROM OLD.status)) THEN
    RAISE EXCEPTION 'The signing deadline or status conflicts with its native closure policy';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dual_tenant_closure_deadline BEFORE UPDATE OF expires_at,status ON envelopes
FOR EACH ROW EXECUTE FUNCTION dual_tenant_closure_deadline();

-- Existing stage and invitation dispatchers already take this lock immediately
-- before their point of no return. Terminal intents use precisely the same lock.
CREATE FUNCTION dual_tenant_closure_blocks_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM dual_tenant_closure_policies WHERE envelope_id=NEW.envelope_id) THEN RETURN NEW; END IF;
  PERFORM dual_tenant_withdrawal_lock(NEW.envelope_id);
  IF EXISTS(SELECT 1 FROM dual_tenant_closure_policies WHERE envelope_id=NEW.envelope_id AND intent IS NOT NULL) THEN
    RAISE EXCEPTION 'Signing has ended under the native closure policy';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dual_tenant_closure_stages BEFORE UPDATE OF dispatch ON dual_tenant_writes
FOR EACH ROW WHEN (NEW.dispatch='intent' AND OLD.dispatch IS DISTINCT FROM NEW.dispatch) EXECUTE FUNCTION dual_tenant_closure_blocks_dispatch();
CREATE TRIGGER dual_tenant_closure_invitations BEFORE UPDATE OF state ON dual_tenant_invitations
FOR EACH ROW WHEN (NEW.state='leased' AND OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION dual_tenant_closure_blocks_dispatch();
CREATE TRIGGER dual_tenant_closure_signers BEFORE UPDATE OF status ON signers
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('notified','signed','declined')) EXECUTE FUNCTION dual_tenant_closure_blocks_dispatch();
CREATE TRIGGER dual_tenant_closure_withdrawal BEFORE UPDATE OF state ON dual_tenant_withdrawals
FOR EACH ROW WHEN (NEW.state='intent' AND OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION dual_tenant_closure_blocks_dispatch();

-- A rolling rollback cannot send the old decline email for a protected
-- agreement: the verified decision must have committed with the local decline.
CREATE FUNCTION dual_tenant_closure_decline_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM dual_tenant_closure_policies p WHERE p.envelope_id=NEW.id
    AND (p.intent->>'kind' IS DISTINCT FROM 'declined'
      OR NOT EXISTS (SELECT 1 FROM signers s WHERE s.id=p.intent->>'signer'
        AND s.envelope_id=NEW.id AND s.status='declined'))) THEN
    RAISE EXCEPTION 'A protected decline requires its captured guest decision';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER dual_tenant_closure_decline_guard AFTER UPDATE ON envelopes
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (NEW.status='declined' AND OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION dual_tenant_closure_decline_guard();
