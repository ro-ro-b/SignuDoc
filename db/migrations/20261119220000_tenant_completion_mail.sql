-- The old worker treats this column as a dispatch fence. Keep it closed for
-- every already-completed envelope, including those without a saved receipt.
UPDATE dual_tenant_agreements a SET completion_emails_sent_at =
  COALESCE(a.completion_released_at, (extract(epoch FROM now()) * 1000)::bigint)
FROM envelopes e
WHERE e.id = a.envelope_id AND e.status = 'completed' AND a.completion_emails_sent_at IS NULL;

CREATE TABLE dual_tenant_completion_mail (
  id uuid PRIMARY KEY,
  envelope_id text NOT NULL REFERENCES dual_tenant_agreements(envelope_id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  role text NOT NULL CHECK (role IN ('owner','guest','copy')),
  signer_id text,
  target_sealed bytea NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','leased','accepted','audited')),
  leased_at bigint,
  source text,
  last_checked_at bigint,
  lookup_attempts integer NOT NULL DEFAULT 0 CHECK (lookup_attempts >= 0),
  message_id text,
  accepted_at bigint,
  UNIQUE (envelope_id, ordinal),
  CHECK ((role = 'owner') = (signer_id IS NULL)),
  CHECK ((state = 'pending') = (leased_at IS NULL)),
  CHECK ((state IN ('accepted','audited')) = (message_id IS NOT NULL)),
  CHECK ((state IN ('accepted','audited')) = (accepted_at IS NOT NULL))
);
CREATE INDEX dual_tenant_completion_mail_pending ON dual_tenant_completion_mail(envelope_id)
  WHERE state IN ('pending','accepted');
CREATE UNIQUE INDEX dual_tenant_completion_mail_provider_message ON dual_tenant_completion_mail(source, message_id)
  WHERE source IS NOT NULL AND message_id IS NOT NULL;
