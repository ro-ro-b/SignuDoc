-- Private proposal staging is not a Dual version. Only the named member may
-- publish it after the owner approves this exact request and operation scope.
create table dual_work_order_counterpart_reviews (
  order_id uuid not null references dual_work_order_negotiations(id) on delete cascade,
  request_id uuid not null,
  base_revision integer not null check (base_revision > 0),
  base_digest text not null,
  actor text not null,
  clauses jsonb not null,
  superseded boolean not null default false,
  created_at bigint not null,
  primary key(order_id, request_id)
);
create unique index dual_work_order_one_pending_review
  on dual_work_order_counterpart_reviews(order_id) where not superseded;
