-- Workspace owners access their archive through the authenticated application.
-- Keep managed Postgres data APIs from exposing the journal and recovery keys.
alter table public.signudoc_retained_pdf_archives enable row level security;
alter table public.signudoc_retained_pdf_copies enable row level security;
