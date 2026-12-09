-- Workspace agreements of 1 to 10 guests (src/lib/dual-tenant, policy
-- owner-update-v2). Additive only: no existing row, template, object or
-- published record is changed, and every row made before (or by an older
-- build after a rollback) reads exactly as it did.
--
-- envelopes.tenant_record_version: which convention a workspace draft is
-- recorded under. 1 (the default, so every envelope made before and every
-- one an older build makes) is the two-guest convention; 2 is the draft the
-- composer made by naming its guests one by one, recorded under
-- owner-update-v2. Local accounts' envelopes keep the default and never read
-- it. The app refuses a value it does not know.
--
-- dual_tenant_agreements.signer_count: the number of guests frozen when an
-- owner-update-v2 agreement is first recorded, and never changed. Empty for
-- every other policy; the app refuses a row where the two disagree.
--
-- dual_tenant_writes.step: also signed_1 … signed_10, the stage recording
-- each guest of an owner-update-v2 agreement.
--
-- dual_tenant_signer_evidence: each owner-update-v2 guest's private
-- evidence, frozen once (the first insert wins; a run that built it again
-- must come out byte for byte the same). Only its SHA-256 is public.
--
-- dual_tenant_invitations: the owner-update-v2 invitation outbox. One row per
-- guest, made in the same transaction that gives them their turn, and never
-- made twice. No plaintext link is kept: the link's token is derived again
-- from the workspace secret and the row's nonce, and only its SHA-256 is
-- stored (beside the signer's own copy of it).
--   state  pending   their turn started; the invitation was not sent yet
--          leased    taken, once, by the one run that sends it now
--          sent      the mail provider confirmed it, with a message id
--          failed    known not sent: it failed before the provider was
--                    asked, so it may be taken again
--          unknown   the provider was asked and did not confirm (an answer
--                    lost or refused): never sent again by itself

alter table public.envelopes
  add column if not exists tenant_record_version smallint not null default 1
    check (tenant_record_version >= 1);

alter table public.dual_tenant_agreements
  add column if not exists signer_count smallint
    check (signer_count is null or signer_count between 1 and 10);

-- The step check was made inline with the table, so it is found by what it
-- checks rather than by a name Postgres gave it.
do $$
declare
  existing record;
begin
  for existing in
    select conname from pg_constraint
    where conrelid = 'public.dual_tenant_writes'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%first_signed%'
  loop
    execute format(
      'alter table public.dual_tenant_writes drop constraint %I',
      existing.conname
    );
  end loop;
end
$$;

alter table public.dual_tenant_writes
  add constraint dual_tenant_writes_step_check
    check (step in (
      'template', 'authority', 'issued', 'first_signed', 'second_signed',
      'signed_1', 'signed_2', 'signed_3', 'signed_4', 'signed_5',
      'signed_6', 'signed_7', 'signed_8', 'signed_9', 'signed_10',
      'completed'
    ));

create table if not exists public.dual_tenant_signer_evidence (
  envelope_id text not null
    references public.dual_tenant_agreements(envelope_id) on delete cascade,
  position smallint not null check (position between 1 and 10),
  signer_id text not null,
  stage text not null,
  evidence bytea not null,
  evidence_sha256 text not null check (evidence_sha256 ~ '^[0-9a-f]{64}$'),
  created_at bigint not null,
  primary key (envelope_id, position),
  unique (envelope_id, signer_id),
  check (stage = 'signed_' || position::text)
);

create table if not exists public.dual_tenant_invitations (
  envelope_id text not null
    references public.dual_tenant_agreements(envelope_id) on delete cascade,
  position smallint not null check (position between 1 and 10),
  signer_id text not null,
  token_nonce text not null check (token_nonce ~ '^[0-9a-f]{64}$'),
  token_sha256 text not null check (token_sha256 ~ '^[0-9a-f]{64}$'),
  -- The confirmed action of the stage this guest's turn rests on: the mint
  -- for the first guest, signed_(position - 1) for every other.
  predecessor_step text not null,
  predecessor_action_id text not null,
  state text not null default 'pending'
    check (state in ('pending', 'leased', 'sent', 'failed', 'unknown')),
  attempts integer not null default 0 check (attempts >= 0),
  activated_at bigint not null,
  leased_at bigint,
  sent_at bigint,
  message_id text,
  last_problem text,
  created_at bigint not null,
  updated_at bigint not null,
  primary key (envelope_id, position),
  unique (envelope_id, signer_id),
  check (
    (position = 1 and predecessor_step = 'issued')
    or (position > 1 and predecessor_step = 'signed_' || (position - 1)::text)
  ),
  check (state <> 'sent' or (message_id is not null and sent_at is not null))
);
