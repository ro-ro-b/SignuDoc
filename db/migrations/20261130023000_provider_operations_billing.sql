-- Managed service Provider Console: operations scope and provider billing.
--
-- provider_console_network(): the network this database is bound to, or NULL
-- when the binding is not exactly one row. Existing databases without a
-- binding belong to Sandbox (db/workspace-network.mjs). Every Provider
-- Console read compares it with the network of the provider's grant before
-- any client row is read, so a grant for one network never reads another.
create function public.provider_console_network() returns text
language plpgsql stable set search_path = '' as $$
declare
  bound text;
  bindings bigint;
begin
  if to_regclass('public.signudoc_network_binding') is null then
    return 'sandbox';
  end if;
  execute 'select max(network), count(*) from public.signudoc_network_binding where singleton'
    into bound, bindings;
  return case when bindings = 1 then bound end;
end;
$$;

-- Provider-managed usage rates. Append-only: a change is a new row effective
-- from its own time, so a statement for an earlier period keeps the rate that
-- applied when each usage item was confirmed. Amounts are integer minor units
-- of the row's currency. A NULL client applies to every client of the
-- provider that has no rate of its own for the same usage, network and time.
-- unit_cost_minor is the provider's own recorded cost per unit in the same
-- currency, or NULL when it is not known; a margin is shown only where it is.
create table public.provider_billing_rates (
  id bigint generated always as identity primary key,
  provider_workspace_id text not null references public.dual_workspaces(id) on delete cascade,
  network text not null check (network in ('sandbox', 'mainnet')),
  client_workspace_id text references public.dual_workspaces(id) on delete cascade,
  usage_kind text not null check (usage_kind in ('agreement_completed', 'document_issued')),
  currency text not null check (currency in ('AUD', 'USD', 'NZD', 'CAD', 'GBP', 'EUR')),
  unit_price_minor bigint not null check (unit_price_minor between 0 and 100000000),
  unit_cost_minor bigint check (unit_cost_minor between 0 and 100000000),
  effective_from bigint not null check (effective_from > 0),
  recorded_at bigint not null check (recorded_at > 0),
  recorded_by text not null check (char_length(recorded_by) between 1 and 200),
  check (client_workspace_id is null or client_workspace_id <> provider_workspace_id)
);

create unique index provider_billing_rates_one_per_instant
  on public.provider_billing_rates (
    provider_workspace_id, network, coalesce(client_workspace_id, ''), usage_kind, effective_from
  );

create index provider_billing_rates_lookup
  on public.provider_billing_rates (provider_workspace_id, network, usage_kind, effective_from desc);

create function public.provider_billing_rates_append_only() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'A recorded provider rate is immutable; record a new rate instead';
end;
$$;

create trigger provider_billing_rates_append_only
  before update on public.provider_billing_rates
  for each row execute function public.provider_billing_rates_append_only();

-- Exact Dual fee readbacks used by the provider statement. Each row is the
-- public action-log answer for one completed action on one network, read
-- without any workspace credential. Only a completed action with an exact fee
-- in base units is kept; anything else is read again later, never guessed.
-- The row says nothing about who the action belongs to: a statement traces an
-- action to its job only through the client's own issuance journal, and only
-- counts it when the account here is the account that journal expects.
create table public.provider_dual_fee_readbacks (
  network text not null check (network in ('sandbox', 'mainnet')),
  action_id text not null check (action_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  account text not null check (account ~ '^0x[0-9a-f]{40}$'),
  action_name text not null check (char_length(action_name) between 1 and 60),
  fee_wei numeric(78, 0) not null check (fee_wei >= 0),
  read_at bigint not null check (read_at > 0),
  primary key (network, action_id)
);

create function public.provider_dual_fee_readbacks_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'A confirmed Dual fee readback is immutable';
end;
$$;

create trigger provider_dual_fee_readbacks_immutable
  before update on public.provider_dual_fee_readbacks
  for each row execute function public.provider_dual_fee_readbacks_immutable();
