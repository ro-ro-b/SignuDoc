-- Private scope and delivery journal. Each grant has one possible mail handoff.
create table dual_tenant_reminder_grants (
  id uuid primary key,
  envelope_id text not null references envelopes(id) on delete cascade,
  workspace_id text not null,
  member_id text not null,
  wallet_id text not null,
  member_label text not null,
  signer_id text not null,
  position integer not null check(position between 1 and 10),
  scope jsonb not null,
  revoke_requested boolean not null default false,
  revoked boolean not null default false check(not revoked or revoke_requested),
  delivery text not null default 'ready' check (delivery in ('ready','unknown','sent')),
  message_id text,
  created_at bigint not null
);
create unique index dual_tenant_one_open_reminder_grant on dual_tenant_reminder_grants(envelope_id) where not revoked;
create table dual_tenant_reminder_actions (
  grant_id uuid not null references dual_tenant_reminder_grants(id) on delete cascade,
  kind text not null check(kind in ('grant','exercise','revoke')),
  snapshot jsonb not null,
  actor text not null,
  template_claimed boolean not null default false,
  template_id text,
  nonce bigint,
  action_id text,
  receipt jsonb,
  primary key(grant_id,kind)
);
