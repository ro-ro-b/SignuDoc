-- New agent commerce acceptances publish one opaque commitment.  The nonce is
-- private, durable and replayed for the same immutable acceptance; old journal
-- rows remain legacy receipts and are intentionally not migrated.
create table public.signudoc_private_agent_pilot_receipt_salts (
  workspace_id text not null,
  run_id text not null,
  catalogue_job_id text not null check (
    catalogue_job_id in ('catalogue-100','museum-attribution','negotiated-brief')
  ),
  salt bytea not null check (octet_length(salt) = 32),
  created_at bigint not null,
  primary key (workspace_id, run_id, catalogue_job_id)
);
