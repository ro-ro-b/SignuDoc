-- Fingerprint receipts are an explicit, private-workflow-only opt-in. The
-- random salt is retained locally so a retry derives the same native input.

create table public.signudoc_private_workflow_receipt_salts (
  workspace_id text not null,
  job_id uuid not null,
  salt bytea not null check (octet_length(salt) = 32),
  created_at bigint not null,
  primary key (workspace_id, job_id),
  foreign key (job_id) references private_agent_jobs(job_id) on delete cascade
);
