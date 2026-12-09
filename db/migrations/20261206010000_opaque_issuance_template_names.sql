-- This ID is independent of the signed receipt and the holder's reference.
-- NULL preserves the exact provider name for existing and in-flight requests.
alter table public.signudoc_demo_statements
  add column public_receipt_id text unique
    check (public_receipt_id ~ '^[0-9a-f]{32}$');

create function public.signudoc_issuance_public_receipt_id_immutable()
  returns trigger language plpgsql set search_path = '' as $$
begin
  if new.public_receipt_id is distinct from old.public_receipt_id then
    raise exception 'The recorded public receipt ID is immutable';
  end if;
  return new;
end;
$$;

create trigger signudoc_issuance_public_receipt_id_immutable
  before update of public_receipt_id on public.signudoc_demo_statements
  for each row execute function public.signudoc_issuance_public_receipt_id_immutable();
