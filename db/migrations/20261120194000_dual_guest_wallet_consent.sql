-- The sender sets a participant's wallet at draft creation. A wallet signature
-- is accepted by the application and its proof digest is committed with signing.
alter table public.signers
  add column signing_wallet_address text,
  add column wallet_consent_sha256 text,
  add constraint signers_signing_wallet_address_valid check (
    signing_wallet_address ~ '^0x[0-9a-f]{40}$' and
    signing_wallet_address <> '0x0000000000000000000000000000000000000000'
  ),
  add constraint signers_wallet_consent_sha256_valid check (
    wallet_consent_sha256 ~ '^[0-9a-f]{64}$'
  ),
  add constraint signers_wallet_consent_at_signature check (
    (wallet_consent_sha256 is not null) = (signing_wallet_address is not null and status = 'signed')
  );

create unique index signers_distinct_agreement_signing_wallet
  on public.signers(envelope_id, signing_wallet_address)
  where signing_wallet_address is not null;

create function public.preserve_signer_wallet_consent() returns trigger language plpgsql as $$
begin
  if new.signing_wallet_address is distinct from old.signing_wallet_address or
     (old.wallet_consent_sha256 is not null and new.wallet_consent_sha256 is distinct from old.wallet_consent_sha256) then
    raise exception using errcode = '23514', message = 'The assigned signing wallet and its recorded consent are fixed.';
  end if;
  return new;
end;
$$;

create trigger preserve_signer_wallet_consent
  before update of signing_wallet_address, wallet_consent_sha256 on public.signers
  for each row execute function public.preserve_signer_wallet_consent();
