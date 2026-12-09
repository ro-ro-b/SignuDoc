-- Separate native retention policy; never changes agreement proof objects.
create table if not exists dual_retention_native (
  workspace_id text primary key references dual_workspaces(id) on delete restrict,
  organization_id text not null,
  owner_address text not null,
  template_name text not null unique,
  template_id text,
  template_dispatched boolean not null default false,
  current_receipt jsonb,
  pending_revision integer,
  created_at bigint not null,
  updated_at bigint not null
);
create table if not exists dual_retention_native_writes (
  workspace_id text not null references dual_retention_native(workspace_id) on delete restrict,
  revision integer not null check (revision > 0),
  intent jsonb not null,
  action_id text,
  object_id text,
  state text not null check (state in ('intent','pending','confirmed')),
  created_at bigint not null,
  updated_at bigint not null,
  primary key (workspace_id, revision)
);
