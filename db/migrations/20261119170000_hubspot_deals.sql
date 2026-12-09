-- The immutable source link survives ordinary draft deletion to prevent a second
-- agreement or a different completion being written to a previously claimed deal.
create table dual_hubspot_deals (
  workspace_id text not null references dual_workspaces(id) on delete cascade,
  portal_id text not null, deal_id text not null, contact_id text not null, template_id text not null,
  review_digest text not null, contact_digest text not null, draft_digest text not null,
  envelope_id text not null unique, created_at bigint not null,
  public_reference text, completion_receipt text, attempted_at bigint, verified_at bigint,
  primary key (portal_id,deal_id),
  check ((public_reference is null) = (completion_receipt is null)),
  check ((completion_receipt is null) = (attempted_at is null))
);
create index dual_hubspot_workspace on dual_hubspot_deals(workspace_id,portal_id,created_at desc);
