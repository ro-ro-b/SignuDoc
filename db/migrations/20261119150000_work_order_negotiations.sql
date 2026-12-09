create table dual_work_order_negotiations (
  id uuid primary key, workspace_id text not null references dual_workspaces(id),
  organization_id text not null, owner_address text not null, wallet_id text not null,
  member_id text not null, member_label text not null,
  title text not null, guest_name text not null, guest_email text not null,
  salt text not null, reused_from uuid references dual_work_order_negotiations(id),
  draft_id text unique, created_at bigint not null
);
create index dual_work_order_workspace on dual_work_order_negotiations(workspace_id, created_at desc);
create table dual_work_order_versions (
  order_id uuid not null references dual_work_order_negotiations(id),
  revision integer not null check (revision > 0),
  request_id uuid not null, kind text not null check(kind in ('opening','proposal','acceptance')),
  clauses jsonb not null, terms_hash text not null, pdf_hash text not null, pdf bytea not null,
  actor text not null, snapshot jsonb not null, template_claimed boolean not null default false,
  template_id text, nonce bigint, action_id text, receipt jsonb,
  primary key(order_id,revision), unique(order_id,request_id)
);
create unique index one_work_order_acceptance on dual_work_order_versions(order_id) where kind='acceptance';
-- A normal draft may be deleted. Keep its original reference so a retry can never
-- create another envelope. Preserve its accepted PDF digest on recording or send.
create function dual_work_order_match_source() returns trigger language plpgsql as $$
begin
  if exists (select 1 from dual_work_order_negotiations n where n.draft_id=new.envelope_id)
    and not exists (select 1 from dual_work_order_negotiations n join dual_work_order_versions v on v.order_id=n.id
      where n.draft_id=new.envelope_id and n.workspace_id=new.workspace_id and n.organization_id=new.organization_id
      and v.kind='acceptance' and v.receipt is not null and v.pdf_hash=new.source_sha256) then
    raise exception 'The agreement must use the accepted work order PDF';
  end if;
  return new;
end $$;
create trigger dual_work_order_source_guard before insert or update of source_sha256,workspace_id,organization_id
  on dual_tenant_agreements for each row execute function dual_work_order_match_source();
