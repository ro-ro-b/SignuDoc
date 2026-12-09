-- New closure policies retain their full scope locally and publish one salted
-- fingerprint. Existing rows remain legacy and keep their existing receipts.
alter table public.dual_tenant_closure_policies
  add column if not exists native_mode text not null default 'legacy'
  check (native_mode in ('legacy', 'private-fingerprint-v1'));

create or replace function public.dual_tenant_closure_frozen() returns trigger language plpgsql as $$
begin
  if (new.id,new.envelope_id,new.expires_at,new.salt,new.native_mode) is distinct from
     (old.id,old.envelope_id,old.expires_at,old.salt,old.native_mode)
    or (old.intent is not null and old.intent is distinct from new.intent)
    or (old.confirmed_at is not null and old.confirmed_at is distinct from new.confirmed_at)
    or (old.notice_claimed_at is not null and old.notice_claimed_at is distinct from new.notice_claimed_at) then
    raise exception 'Closure policy and captured decision are immutable';
  end if;
  return new;
end $$;
