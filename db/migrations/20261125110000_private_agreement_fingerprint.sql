-- New v2 agreements may keep their complete lifecycle commitment private
-- while publishing exactly one salted fingerprint per native stage.  This is
-- additive: existing agreements retain `legacy`, their exact templates and
-- their previously recorded public snapshots.

alter table public.dual_tenant_agreements
  add column if not exists native_mode text not null default 'legacy'
    check (native_mode in ('legacy', 'private-fingerprint-v1')),
  add column if not exists private_fingerprint_salt bytea;

alter table public.dual_tenant_agreements
  add constraint dual_tenant_agreements_private_fingerprint_mode_check
  check (
    (native_mode = 'legacy' and private_fingerprint_salt is null)
    or (native_mode = 'private-fingerprint-v1'
        and private_fingerprint_salt is not null
        and octet_length(private_fingerprint_salt) = 32)
  );

-- Both are an agreement's immutable recording convention.  No later update
-- can silently change a public commitment's opening or disclosure mode.
create or replace function public.signudoc_guard_private_agreement_mode()
returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and (
    new.native_mode is distinct from old.native_mode
    or new.private_fingerprint_salt is distinct from old.private_fingerprint_salt
  ) then
    raise exception 'private agreement native mode and salt are immutable';
  end if;
  return new;
end $$;

drop trigger if exists signudoc_guard_private_agreement_mode on public.dual_tenant_agreements;
create trigger signudoc_guard_private_agreement_mode
before update on public.dual_tenant_agreements
for each row execute function public.signudoc_guard_private_agreement_mode();
