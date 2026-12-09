-- The owner's withdrawal of a sent workspace agreement
-- (src/lib/dual-tenant/withdrawal.ts). Additive only: no agreement, write,
-- invitation, sealed PDF or verifier policy changes, and an agreement with
-- no row here reads and moves on exactly as before.
--
-- dual_tenant_withdrawals: at most one per agreement.
--   native_template_*  the withdrawal's own one-supply private-mint template
--                      in the owner's organization: created once
--                      (template_dispatched), found again by its exact name,
--                      never made twice
--   intent             the owner's one mint, prepared at an explicit action
--                      number and committed (state 'intent') before its one
--                      execute. From then on no stage of the agreement is
--                      claimed for Dual and no invitation is leased (the
--                      triggers below), and the app opens no signing link and
--                      takes no signature or decline, until it is resolved.
--   receipt            kept once the mint reads back exactly; the agreement
--                      is voided in the same transaction ('withdrawn'), and
--                      only then (dual_tenant_withdrawal_void_guard)
--   'not_applied'      only when another action of the owner's account
--                      settled at the intent's number, so it can never apply:
--                      the hold is lifted and the owner may withdraw again
--
-- Dual holds only identifiers, digests and the event; the document, the
-- guests and every signature stay here, unchanged.

create table if not exists public.dual_tenant_withdrawals (
  envelope_id text primary key references public.envelopes(id) on delete cascade,
  workspace_id text not null,
  native_template_name text not null unique
    check (native_template_name ~ '^sd-withdrawal-[0-9a-f]{32}$'),
  native_template_id text
    check (native_template_id is null or native_template_id ~ '^[0-9a-f]{24}$'),
  template_dispatched boolean not null default false,
  state text not null default 'open'
    check (state in ('open', 'intent', 'not_applied', 'withdrawn')),
  intent jsonb,
  action_id text,
  receipt jsonb,
  created_at bigint not null,
  updated_at bigint not null,
  check ((state = 'open') = (intent is null)),
  check ((state = 'withdrawn') = (receipt is not null))
);

create or replace function public.dual_tenant_withdrawals_frozen()
returns trigger language plpgsql as $$
declare
  renewed boolean := old.state = 'not_applied' and new.state = 'intent';
begin
  if new.envelope_id is distinct from old.envelope_id
    or new.workspace_id is distinct from old.workspace_id
    or new.native_template_name is distinct from old.native_template_name
    or new.created_at is distinct from old.created_at
    or (old.native_template_id is not null and new.native_template_id is distinct from old.native_template_id)
    or (old.template_dispatched and not new.template_dispatched)
    or (new.state is distinct from old.state and not (
      (old.state = 'open' and new.state = 'intent')
      or (old.state = 'intent' and new.state in ('not_applied', 'withdrawn'))
      or renewed))
    or (old.intent is not null and new.intent is distinct from old.intent and not renewed)
    or (old.action_id is not null and new.action_id is distinct from old.action_id
      and not (renewed and new.action_id is null))
    or (old.receipt is not null and new.receipt is distinct from old.receipt) then
    raise exception 'dual_tenant_withdrawals: a withdrawal only moves forward, and its intent and receipt never change';
  end if;
  return new;
end $$;

drop trigger if exists dual_tenant_withdrawals_frozen on public.dual_tenant_withdrawals;
create trigger dual_tenant_withdrawals_frozen
  before update on public.dual_tenant_withdrawals
  for each row execute function public.dual_tenant_withdrawals_frozen();

-- The one lock a withdrawal's commit and anything it holds take, after the
-- envelope's row, so a stage claimed or an invitation leased either commits
-- before the intent (which then refuses) or sees it. Volatile, so the check
-- after it reads what was committed while it waited.
create or replace function public.dual_tenant_withdrawal_lock(envelope text)
returns void language sql as $$
  select pg_advisory_xact_lock(hashtextextended('dual_tenant_withdrawal:' || envelope, 0));
$$;

create or replace function public.dual_tenant_withdrawal_held(envelope text)
returns boolean language sql volatile as $$
  select exists (
    select 1 from public.dual_tenant_withdrawals w
    where w.envelope_id = envelope and w.state in ('intent', 'withdrawn')
  );
$$;

-- A stage's point of no return ('none' to 'intent'), never once held. The
-- agreement's key ('authority') and its template are not stages.
create or replace function public.dual_tenant_withdrawal_hold_writes()
returns trigger language plpgsql as $$
begin
  if new.dispatch = 'intent' and old.dispatch is distinct from 'intent'
    and new.step not in ('template', 'authority') then
    perform public.dual_tenant_withdrawal_lock(new.envelope_id);
    if public.dual_tenant_withdrawal_held(new.envelope_id) then
      raise exception 'dual_tenant_writes: this agreement is being withdrawn; no stage is sent for it';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists dual_tenant_withdrawal_hold_writes on public.dual_tenant_writes;
create trigger dual_tenant_withdrawal_hold_writes
  before update of dispatch on public.dual_tenant_writes
  for each row execute function public.dual_tenant_withdrawal_hold_writes();

-- A fresh invitation lease, never once held.
create or replace function public.dual_tenant_withdrawal_hold_invitations()
returns trigger language plpgsql as $$
begin
  if new.state = 'leased' and old.state is distinct from 'leased' then
    perform public.dual_tenant_withdrawal_lock(new.envelope_id);
    if public.dual_tenant_withdrawal_held(new.envelope_id) then
      raise exception 'dual_tenant_invitations: this agreement is being withdrawn; no invitation is sent for it';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists dual_tenant_withdrawal_hold_invitations on public.dual_tenant_invitations;
create trigger dual_tenant_withdrawal_hold_invitations
  before update of state on public.dual_tenant_invitations
  for each row execute function public.dual_tenant_withdrawal_hold_invitations();

-- A workspace agreement is voided only by its owner's withdrawal, kept with
-- its receipt in the same transaction.
create or replace function public.dual_tenant_withdrawal_void_guard()
returns trigger language plpgsql as $$
begin
  if new.status = 'voided' and old.status is distinct from 'voided'
    and exists (select 1 from public.dual_tenant_agreements a where a.envelope_id = new.id)
    and not exists (
      select 1 from public.dual_tenant_withdrawals w
      where w.envelope_id = new.id and w.state = 'withdrawn' and w.receipt is not null
    ) then
    raise exception 'envelopes: a workspace agreement is voided only by its owner''s withdrawal confirmed on Dual';
  end if;
  return new;
end $$;

drop trigger if exists dual_tenant_withdrawal_void_guard on public.envelopes;
create trigger dual_tenant_withdrawal_void_guard
  before update of status on public.envelopes
  for each row execute function public.dual_tenant_withdrawal_void_guard();
