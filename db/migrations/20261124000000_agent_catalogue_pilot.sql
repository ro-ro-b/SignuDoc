-- Two public, synthetic agent jobs. No private identities or payment credentials.
create table if not exists signudoc_agent_pilot_pair (
  run_id uuid primary key, pairing jsonb not null, enrolled_at timestamptz not null default now()
);
create table if not exists signudoc_agent_pilot_job (
  run_id uuid not null references signudoc_agent_pilot_pair(run_id),
  job_id text not null check (job_id in ('museum-attribution','catalogue-100')),
  exchange jsonb not null, delivery jsonb, primary key(run_id,job_id)
);
create table if not exists signudoc_agent_pilot_payment (
  run_id uuid not null, catalogue_job_id text not null check (catalogue_job_id='catalogue-100'),
  final_acceptance_event_hash text not null, terms_hash text not null, delivery_hash text not null,
  amount integer not null check (amount=1800), currency text not null check (currency='aud'),
  idempotency_key text not null unique, workspace_id text not null, account_id text not null,
  reserved_at timestamptz not null default now(),
  payment_intent_id text unique, charge_id text unique, verified_at timestamptz,
  checks integer not null default 0, primary key(run_id,catalogue_job_id),
  foreign key(run_id,catalogue_job_id) references signudoc_agent_pilot_job(run_id,job_id)
);
