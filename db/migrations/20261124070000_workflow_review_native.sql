alter table public.dual_agent_pilot_jobs
  drop constraint dual_agent_pilot_jobs_catalogue_job_id_check;
alter table public.dual_agent_pilot_jobs
  add constraint dual_agent_pilot_jobs_catalogue_job_id_check
  check (catalogue_job_id in ('catalogue-100', 'museum-attribution', 'negotiated-brief', 'workflow-review'));
