create table public.signudoc_document_backup_checks (
  workspace_id text not null,
  reference text not null,
  role text not null check (role in ('primary', 'replica')),
  endpoint_fingerprint text not null check (endpoint_fingerprint ~ '^[0-9a-f]{64}$'),
  status text not null check (status in ('verified', 'unavailable')),
  checked_at timestamptz not null,
  primary key (workspace_id, reference, role, endpoint_fingerprint),
  foreign key (workspace_id, reference)
    references public.signudoc_document_encrypted_backups (workspace_id, reference) on delete cascade
);
