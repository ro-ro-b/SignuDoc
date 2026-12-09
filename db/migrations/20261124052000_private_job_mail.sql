-- One dispatch for an owner-confirmed private job invitation. A lost provider
-- response remains pending so a refresh cannot deliver a second message.
CREATE TABLE signudoc_private_job_mail (
  job_id uuid PRIMARY KEY references private_agent_jobs(job_id) on delete cascade,
  status text NOT NULL CHECK (status IN ('sending','accepted','uncertain')),
  created_at timestamptz NOT NULL DEFAULT now()
);
