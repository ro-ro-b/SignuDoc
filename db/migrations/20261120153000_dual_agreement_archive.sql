-- Recovery stays available when the source envelope's storage is retired.
create table if not exists dual_agreement_archives (
  envelope_id text primary key,
  workspace_id text not null references dual_workspaces(id) on delete restrict,
  organization_id text not null,
  owner_address text not null,
  agreement_record jsonb not null,
  state jsonb not null,
  key_sealed bytea not null,
  staging_ciphertext bytea
);
create index if not exists dual_agreement_archives_workspace
  on dual_agreement_archives (workspace_id);
