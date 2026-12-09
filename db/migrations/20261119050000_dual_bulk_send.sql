create table if not exists dual_bulk_batches (
 id text primary key,
 workspace_id text not null references dual_workspaces(id) on delete restrict,
 organization_id text not null,
 owner_address text not null,
 request_key text not null,
 request_sha256 text not null,
 plan jsonb not null,
 plan_sha256 text not null,
 template_name text not null unique,
 native_template_id text,
 template_dispatched boolean not null default false,
 native_receipt jsonb,
 native_pending jsonb,
 created_at bigint not null,
 updated_at bigint not null,
 unique(workspace_id,request_key)
);
create table if not exists dual_bulk_rows (
 batch_id text not null references dual_bulk_batches(id) on delete restrict,
 position integer not null check(position between 1 and 10),
 state text not null check(state in ('planned','draft_intent','draft_ready','record_pending','issued','send_intent','dispatched','held')),
 envelope_id text references envelopes(id) on delete restrict,
 draft_sha256 text,
 private_payload bytea,
 seal_key_id text not null,
 issued_receipt jsonb,
 dispatch_receipt jsonb,
 hold_reason text,
 updated_at bigint not null,
 primary key(batch_id,position)
);
create table if not exists dual_bulk_native_writes (
 batch_id text not null references dual_bulk_batches(id) on delete restrict,
 revision integer not null,
 intent jsonb not null,
 receipt jsonb,
 created_at bigint not null,
 primary key(batch_id,revision)
);
