create table dual_completion_subscriptions (
 id uuid primary key, workspace_id text not null references dual_workspaces(id), organization_id text not null,
 owner_address text not null, destination_id text not null, destination_hash text not null,
 public_key text not null, created_at bigint not null, active_at bigint,
 revocation_requested boolean not null default false, revoked boolean not null default false check(not revoked or revocation_requested)
);
create unique index dual_completion_one_subscription on dual_completion_subscriptions(workspace_id,destination_id) where not revoked;
create table dual_completion_policies (
 subscription_id uuid not null references dual_completion_subscriptions(id), kind text not null check(kind in ('authorize','revoke')),
 actor text not null, snapshot jsonb not null, template_claimed boolean not null default false, template_id text,
 nonce bigint, action_id text, receipt jsonb, primary key(subscription_id,kind)
);
create table dual_completion_deliveries (
 id uuid primary key, subscription_id uuid not null references dual_completion_subscriptions(id),
 envelope_id text not null, published_at bigint not null, created_at bigint not null, next_at bigint not null,
 state text not null default 'pending' check(state in ('pending','held','sending','unknown','delivered')),
 payload text, event_id text, attempts integer not null default 0, proof_failures integer not null default 0,
 last_status integer, last_detail text, started_at bigint, acknowledged_at bigint,
 unique(subscription_id,envelope_id), unique(subscription_id,event_id)
);
create index dual_completion_due on dual_completion_deliveries(state,next_at);
create table dual_completion_attempts (
 delivery_id uuid not null references dual_completion_deliveries(id), attempt integer not null,
 started_at bigint not null, finished_at bigint, status integer, outcome text not null check(outcome in ('sending','unknown','delivered','held')),
 primary key(delivery_id,attempt)
);
