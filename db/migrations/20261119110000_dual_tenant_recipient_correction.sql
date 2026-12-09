-- One confirmed email change reserves one fresh draft id before any native dispatch.
-- The address stays in the private database. Only the four native ids travel to Dual.
alter table public.dual_tenant_withdrawals
  add column correction_position integer,
  add column corrected_email text,
  add column replacement_id text unique,
  add column replacement_created_at bigint,
  add constraint dual_tenant_correction_complete check (
    (correction_position is null and corrected_email is null and replacement_id is null and replacement_created_at is null)
    or (correction_position is not null and correction_position between 1 and 10
      and corrected_email is not null and length(corrected_email) between 3 and 320
      and replacement_id is not null and replacement_id <> envelope_id
      and (replacement_created_at is null or state = 'withdrawn'))
  );

alter table public.envelopes add column tenant_correction_of text
  references public.dual_tenant_withdrawals(envelope_id) deferrable initially deferred;
create unique index dual_tenant_one_corrected_draft on public.envelopes(tenant_correction_of)
  where tenant_correction_of is not null;

create function public.dual_tenant_correction_frozen() returns trigger language plpgsql as $$
begin
  if row(new.correction_position, new.corrected_email, new.replacement_id)
    is distinct from row(old.correction_position, old.corrected_email, old.replacement_id)
    or (old.replacement_created_at is not null and new.replacement_created_at is distinct from old.replacement_created_at)
  then raise exception 'The authorized correction and its replacement are immutable'; end if;
  if new.correction_position is not null and new.state = 'intent' and old.state <> 'intent'
    and (new.intent #>> '{snapshot,confirmed_step}' is distinct from 'issued'
      or exists(select 1 from public.signers where envelope_id = new.envelope_id
        and (signed_at is not null or status = 'signed'))) then
    raise exception 'A signed agreement cannot be corrected';
  end if;
  return new;
end $$;
create trigger dual_tenant_correction_frozen before update on public.dual_tenant_withdrawals
  for each row execute function public.dual_tenant_correction_frozen();

-- The existing signing, invitation and stage guards all consult this function.
create or replace function public.dual_tenant_withdrawal_held(envelope text)
returns boolean language sql volatile as $$
  select exists (select 1 from public.dual_tenant_withdrawals w
    where w.envelope_id = envelope and (w.correction_position is not null or w.state in ('intent', 'withdrawn')));
$$;

-- An older app cannot issue a corrected draft without committing the native chain.
create function public.dual_tenant_correction_record_guard() returns trigger language plpgsql as $$
declare parent text; expected text;
begin
  select tenant_correction_of into parent from public.envelopes where id = new.envelope_id;
  if parent is null then return new; end if;
  select 'v1:' || a.object_id || ':' || (w.receipt #>> '{snapshot,confirmed_action_id}')
    || ':' || (w.receipt->>'objectId') || ':' || (w.receipt->>'actionId') into expected
  from public.dual_tenant_withdrawals w join public.dual_tenant_agreements a on a.envelope_id = w.envelope_id
  where w.envelope_id = parent and w.replacement_id = new.envelope_id
    and w.state = 'withdrawn' and w.receipt #>> '{snapshot,confirmed_step}' = 'issued'
    and w.workspace_id = new.workspace_id and a.workspace_id = new.workspace_id;
  if expected is null or (convert_from(new.manifest,'UTF8')::jsonb ->> 'correction') is distinct from expected then
    raise exception 'A corrected agreement must commit its exact native withdrawal and original issue';
  end if;
  return new;
end $$;
create trigger dual_tenant_correction_record_guard before insert on public.dual_tenant_agreements
  for each row execute function public.dual_tenant_correction_record_guard();

-- A template may have been deleted since the original was sent. Its frozen
-- assignment is the source of a replacement's fresh approval.
create function public.dual_tenant_correction_parent(child text)
returns text language sql stable as $$
  select tenant_correction_of from public.envelopes where id=child;
$$;
drop trigger dual_tenant_approval_source_guard on public.dual_tenant_approvals;
create trigger dual_tenant_approval_source_guard before insert on public.dual_tenant_approvals
  for each row when (public.dual_tenant_correction_parent(new.envelope_id) is null)
  execute function public.dual_tenant_approval_source_guard();
create function public.dual_tenant_correction_approval_guard() returns trigger language plpgsql as $$
begin
  if not exists (
    select 1 from public.dual_tenant_approvals p
    where p.envelope_id=public.dual_tenant_correction_parent(new.envelope_id)
    and row(p.workspace_id,p.policy,p.template_id,p.template_sha256,p.approver_wallet_id,p.approver_member_id,p.approver_label,p.approval_route)
      is not distinct from row(new.workspace_id,new.policy,new.template_id,new.template_sha256,new.approver_wallet_id,new.approver_member_id,new.approver_label,new.approval_route)
  ) or new.template_dispatched or new.native_template_id is not null or new.decision is not null
    or new.action_id is not null or new.receipt is not null then
    raise exception 'A replacement must begin with the original approval assignment and a fresh decision';
  end if;
  return new;
end $$;
create trigger dual_tenant_correction_approval_guard before insert on public.dual_tenant_approvals
  for each row when (public.dual_tenant_correction_parent(new.envelope_id) is not null)
  execute function public.dual_tenant_correction_approval_guard();

create function public.dual_tenant_correction_child_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and new.tenant_correction_of is distinct from old.tenant_correction_of then
    raise exception 'A replacement cannot change its original agreement';
  end if;
  if new.tenant_correction_of is not null and not exists (
    select 1 from public.dual_tenant_withdrawals w where w.envelope_id=new.tenant_correction_of
    and w.replacement_id=new.id and w.workspace_id=new.workspace_id and w.state='withdrawn'
  ) then raise exception 'A replacement needs its confirmed original withdrawal'; end if;
  return new;
end $$;
create trigger dual_tenant_correction_child_guard before insert or update of tenant_correction_of on public.envelopes
  for each row execute function public.dual_tenant_correction_child_guard();
