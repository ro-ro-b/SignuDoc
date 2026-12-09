create table public.dual_tenant_signing_progress (
  signer_id text primary key,
  envelope_id text not null,
  token_sha256 text not null check (token_sha256 ~ '^[0-9a-f]{64}$'),
  manifest_sha256 text not null check (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  revision uuid not null,
  saved_at bigint not null,
  seal_key_id text not null,
  sealed_fields bytea not null,
  foreign key (signer_id, envelope_id) references public.signers(id, envelope_id) on delete cascade
);

create function public.signudoc_clear_inactive_progress() returns trigger language plpgsql as $$
begin
  if new.status <> 'notified' or new.signing_token_hash is distinct from old.signing_token_hash then
    delete from public.dual_tenant_signing_progress where signer_id = new.id;
  end if;
  return new;
end $$;
create trigger dual_tenant_clear_inactive_progress
  after update of status, signing_token_hash on public.signers
  for each row execute function public.signudoc_clear_inactive_progress();
