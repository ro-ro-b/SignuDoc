create table public.agreement_library_saves (
  workspace_id text not null references public.dual_workspaces(id) on delete cascade,
  request_id uuid not null,
  intent_sha256 text not null check (intent_sha256 ~ '^[a-f0-9]{64}$'),
  envelope_id text unique references public.envelopes(id) on delete set null,
  primary key (workspace_id, request_id)
);

-- Retain the consumed request ID if its draft is deleted, so a stale retry
-- cannot recreate an agreement the owner removed.
