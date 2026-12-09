CREATE TABLE dual_invitation_controls (
  id uuid PRIMARY KEY, workspace_id text NOT NULL, envelope_id text NOT NULL,
  position smallint NOT NULL, signer_id text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('resend','replace')),
  state text NOT NULL CHECK (state IN ('held','ready','unknown','sent')),
  old_hash text NOT NULL, next_nonce text NOT NULL, next_hash text NOT NULL,
  scope jsonb, created_at bigint NOT NULL, message_id text,
  FOREIGN KEY(envelope_id,position) REFERENCES dual_tenant_invitations(envelope_id,position) ON DELETE CASCADE
);
CREATE UNIQUE INDEX dual_invitation_one_in_progress ON dual_invitation_controls(envelope_id,position)
  WHERE state IN ('held','ready');
CREATE TABLE dual_invitation_control_actions (
  grant_id uuid NOT NULL REFERENCES dual_invitation_controls(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind='exercise'), snapshot jsonb NOT NULL, actor text NOT NULL,
  template_claimed boolean NOT NULL DEFAULT false, template_id text, nonce bigint, action_id text, receipt jsonb,
  PRIMARY KEY(grant_id,kind)
);
