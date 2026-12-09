-- The owner's withdrawal hold (20261119100000_dual_tenant_withdrawal.sql),
-- kept by the database itself, so that it holds even with an earlier build
-- of the app serving (after a rollback) that knows nothing of withdrawals.
-- Additive only: two triggers, and only an envelope with a withdrawal row
-- of a workspace agreement is ever looked at further; every other envelope,
-- signer and classic flow reads and moves on exactly as before.
--
-- While a withdrawal holds a workspace agreement (its intent committed, or
-- its receipt kept):
--   signers    no guest is given a turn (pending to notified), signs or
--              declines
--   envelopes  it is not completed or declined
-- The withdrawal's own finalize voids it (dual_tenant_withdrawal_void_guard)
-- and clears its guests' links without changing any guest's status, so
-- neither applies to it.
--
-- Lock order, as everywhere else: the envelope's row first (every flow that
-- changes a guest's status on a workspace agreement takes it first: signing,
-- declining, releaseTurn), then dual_tenant_withdrawal_lock, as the
-- withdrawal's commit and finalize do. The check after the lock reads what
-- was committed while it waited.

create or replace function public.dual_tenant_withdrawal_may_hold(envelope text)
returns boolean language sql stable as $$
  select exists (
    select 1 from public.dual_tenant_withdrawals w
    join public.dual_tenant_agreements a on a.envelope_id = w.envelope_id
    where w.envelope_id = envelope
  );
$$;

create or replace function public.dual_tenant_withdrawal_hold_signers()
returns trigger language plpgsql as $$
begin
  if new.status is distinct from old.status
    and new.status in ('notified', 'signed', 'declined')
    and public.dual_tenant_withdrawal_may_hold(new.envelope_id) then
    perform public.dual_tenant_withdrawal_lock(new.envelope_id);
    if public.dual_tenant_withdrawal_held(new.envelope_id) then
      raise exception 'signers: this agreement is being withdrawn; no guest is given a turn, signs or declines';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists dual_tenant_withdrawal_hold_signers on public.signers;
create trigger dual_tenant_withdrawal_hold_signers
  before update of status on public.signers
  for each row execute function public.dual_tenant_withdrawal_hold_signers();

create or replace function public.dual_tenant_withdrawal_hold_envelopes()
returns trigger language plpgsql as $$
begin
  if new.status is distinct from old.status
    and new.status in ('completed', 'declined')
    and public.dual_tenant_withdrawal_may_hold(new.id) then
    perform public.dual_tenant_withdrawal_lock(new.id);
    if public.dual_tenant_withdrawal_held(new.id) then
      raise exception 'envelopes: this agreement is being withdrawn; it is not completed or declined';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists dual_tenant_withdrawal_hold_envelopes on public.envelopes;
create trigger dual_tenant_withdrawal_hold_envelopes
  before update of status on public.envelopes
  for each row execute function public.dual_tenant_withdrawal_hold_envelopes();
