-- Keep historical Wattle Creek and document rows on their original ledger.
alter table public.signudoc_demo_statements
  add column network text not null default 'sandbox' check (network in ('sandbox', 'mainnet')),
  add column mainnet_organization_id text check (mainnet_organization_id ~ '^[0-9a-f]{24}$'),
  add column mainnet_fee_rate jsonb,
  add constraint signudoc_issuance_network_shape check (
    (network = 'sandbox' and mainnet_organization_id is null and mainnet_fee_rate is null)
    or (network = 'mainnet' and document_type is not null and issuer_held
      and not status_tracking and mainnet_organization_id is not null
      and mainnet_fee_rate is not null and jsonb_typeof(mainnet_fee_rate) = 'object'
      and (anchor is null or (
        anchor->>'network' is not distinct from 'dual-mainnet'
        and anchor->>'organizationId' is not distinct from mainnet_organization_id
      )))
  );

-- The same native identifier on distinct ledgers refers to different records.
alter table public.signudoc_demo_statements
  drop constraint signudoc_demo_statements_template_id_key,
  drop constraint signudoc_demo_statements_action_id_key,
  add unique (network, template_id),
  add unique (network, action_id);

drop index public.signudoc_document_source;
create index signudoc_document_source
  on public.signudoc_demo_statements (workspace_id, network, upload_sha256, issuer_held)
  where document_type is not null;

create function public.signudoc_document_network_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.network, new.mainnet_organization_id, new.mainnet_fee_rate)
     is distinct from (old.network, old.mainnet_organization_id, old.mainnet_fee_rate) then
    raise exception 'The recorded issuance network and fee intent are immutable';
  end if;
  return new;
end;
$$;

create trigger signudoc_document_network_immutable
  before update of network, mainnet_organization_id, mainnet_fee_rate
  on public.signudoc_demo_statements
  for each row execute function public.signudoc_document_network_immutable();
