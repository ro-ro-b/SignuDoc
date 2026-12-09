-- Previously issued corrections have no carried signatures and retain their v1 link.
alter table public.dual_tenant_withdrawals add column correction_signed_count integer not null default 0
  check (correction_signed_count between 0 and 9 and
    (correction_signed_count=0 or (correction_position is not null and correction_position>correction_signed_count)));

create or replace function public.dual_tenant_correction_frozen() returns trigger language plpgsql as $$
begin
  if row(new.correction_position,new.corrected_email,new.replacement_id,new.correction_signed_count)
    is distinct from row(old.correction_position,old.corrected_email,old.replacement_id,old.correction_signed_count)
    or (old.replacement_created_at is not null and new.replacement_created_at is distinct from old.replacement_created_at)
  then raise exception 'The authorized correction and its replacement are immutable'; end if;
  if new.correction_position is not null and new.state='intent' and old.state<>'intent' and (
    new.intent #>> '{snapshot,confirmed_step}' is distinct from
      (case when new.correction_signed_count=0 then 'issued' else 'signed_'||new.correction_signed_count end)
    or exists(select 1 from public.signers s where s.envelope_id=new.envelope_id and
      ((s.sign_order<=new.correction_signed_count) is distinct from (s.signed_at is not null)
        or (s.sign_order<=new.correction_signed_count) is distinct from (s.status='signed')))
    or (select count(*) from public.dual_tenant_writes j where j.envelope_id=new.envelope_id
      and j.settled='confirmed' and j.step like 'signed\_%')<>new.correction_signed_count
  ) then raise exception 'Original signatures must match the frozen correction prefix'; end if;
  return new;
end $$;

create or replace function public.dual_tenant_correction_record_guard() returns trigger language plpgsql as $$
declare parent text; expected text;
begin
  select tenant_correction_of into parent from public.envelopes where id=new.envelope_id;
  if parent is null then return new; end if;
  select (case when w.correction_signed_count=0 then 'v1' else 'v2' end)||':'||a.object_id||':'||j.result_id||
    ':'||(w.receipt->>'objectId')||':'||(w.receipt->>'actionId') into expected
  from public.dual_tenant_withdrawals w join public.dual_tenant_agreements a on a.envelope_id=w.envelope_id
    join public.dual_tenant_writes j on j.envelope_id=a.envelope_id and j.step='issued' and j.settled='confirmed'
  where w.envelope_id=parent and w.replacement_id=new.envelope_id and w.state='withdrawn'
    and w.workspace_id=new.workspace_id and a.workspace_id=new.workspace_id
    and w.receipt #>> '{snapshot,confirmed_step}' =
      (case when w.correction_signed_count=0 then 'issued' else 'signed_'||w.correction_signed_count end);
  if expected is null or (convert_from(new.manifest,'UTF8')::jsonb ->> 'correction') is distinct from expected then
    raise exception 'A corrected agreement must commit its exact native withdrawal and original issue'; end if;
  return new;
end $$;
