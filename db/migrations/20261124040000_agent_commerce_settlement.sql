-- Separate from the catalogue pilot: one immutable, owner-scoped settlement
-- binding for a signed negotiated brief.  This table contains no Stripe key.
alter table public.dual_agent_pilot_jobs drop constraint dual_agent_pilot_jobs_catalogue_job_id_check;
alter table public.dual_agent_pilot_jobs add constraint dual_agent_pilot_jobs_catalogue_job_id_check
  check (catalogue_job_id in ('catalogue-100','museum-attribution','negotiated-brief'));

create table public.signudoc_agent_commerce_settlements (
  workspace_id text not null,
  job_id uuid not null,
  commitment_id uuid not null references public.signudoc_agent_spend_commitments(id),
  owner_address text not null,
  buyer_public_key text not null,
  offer_hash text not null,
  delivery_acceptance_hash text not null,
  amount_minor integer not null check (amount_minor >= 0),
  currency text not null check (currency = 'AUD'),
  native_receipt jsonb not null,
  idempotency_key text not null,
  provider text,
  payment_intent_id text,
  charge_id text,
  verified_at timestamptz,
  checks integer not null default 0 check (checks >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, job_id),
  unique (commitment_id),
  unique (idempotency_key),
  check (
    (amount_minor = 0 and provider is null and payment_intent_id is null and charge_id is null)
    or
    (amount_minor > 0 and provider is not null and provider = 'stripe-test' and payment_intent_id is not null and ((charge_id is null and verified_at is null) or (charge_id is not null and verified_at is not null)))
    or
    (amount_minor > 0 and provider is null and payment_intent_id is null and charge_id is null and verified_at is null)
  )
);
create unique index signudoc_agent_commerce_settlements_provider_intent
  on public.signudoc_agent_commerce_settlements(payment_intent_id)
  where payment_intent_id is not null;
