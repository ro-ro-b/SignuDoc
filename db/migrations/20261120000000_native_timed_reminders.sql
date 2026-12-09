-- A timer is eligible only after the owner's exact native grant was confirmed.
create table dual_tenant_reminder_timers (
  id uuid primary key,
  envelope_id text not null references envelopes(id) on delete cascade,
  workspace_id text not null,
  signer_id text not null,
  position integer not null check (position between 1 and 10),
  due_at bigint not null,
  expires_at bigint not null check (expires_at > due_at),
  scope jsonb not null,
  created_at bigint not null,
  state text not null default 'confirming' check (state in ('confirming','scheduled','expired','stopped','leased','sent')),
  revoke_requested boolean not null default false,
  revoked boolean not null default false check (not revoked or revoke_requested),
  last_checked_at bigint,
  next_check bigint not null default 0,
  reason text,
  execution jsonb,
  target_sealed bytea,
  provider_source text,
  message_id text,
  audited_at bigint,
  lookup_attempts integer not null default 0,
  check (state not in ('leased','sent') or (execution is not null and target_sealed is not null)),
  check ((state = 'sent') = (message_id is not null))
);
create unique index dual_tenant_open_timer on dual_tenant_reminder_timers(envelope_id)
where not revoked and state in ('confirming','scheduled');
-- An ambiguous handoff can never be replaced by a new timer for the same guest.
create unique index dual_tenant_attempted_timer on dual_tenant_reminder_timers(envelope_id,signer_id)
where state in ('leased','sent');
create index dual_tenant_due_timer on dual_tenant_reminder_timers(next_check,due_at)
where state in ('scheduled','leased');
create table dual_tenant_timer_actions (
  grant_id uuid not null references dual_tenant_reminder_timers(id) on delete cascade,
  kind text not null check(kind in ('grant','revoke')),
  snapshot jsonb not null,
  actor text not null,
  template_claimed boolean not null default false,
  template_id text,
  nonce bigint,
  action_id text,
  receipt jsonb,
  primary key(grant_id,kind)
);
