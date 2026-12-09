-- Optional workflow declarations are pinned inside the existing JSON brief.
-- This separate flag preserves legacy brief bytes and receipts unchanged.
alter table private_agent_jobs
  add column workflow_review_revoked boolean not null default false;
