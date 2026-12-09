-- Ordered approval routes. A template that needs approval may name an
-- ordered route of 2 to 5 distinct approvers instead of its owner or one
-- member: accepted members of the workspace's organization and, at most once
-- and at any step, the workspace owner. Each agreement drafted from it is
-- decided step by step on Dual, each step by its own approver's account, and
-- nothing is sent until every step's approval is read back in order.
--
-- Additive only. No column is added to dual_tenant_agreement_templates: bulk
-- sends digest its rows, so its shape stays exactly as it is. Templates,
-- drafts, manifests and receipts made before keep their exact bytes, and
-- every owner-v1 and member-v1 row reads exactly as it did.

-- A route as a template and a draft keep it: a JSON array of 2 to 5 steps,
-- each {"kind": "owner"} or {"kind": "member", "wallet_id", "member_id",
-- "label"}, the owner at most once and every member once. CASE keeps each
-- test from running on a value of the wrong type.
create or replace function public.dual_tenant_approval_route_ok(route jsonb)
returns boolean language sql immutable as $$
  select case
    when route is null or jsonb_typeof(route) <> 'array' then false
    when jsonb_array_length(route) not between 2 and 5 then false
    else coalesce((
      select bool_and(
          case
            when jsonb_typeof(s) <> 'object' then false
            when s ->> 'kind' = 'owner' then
              (select count(*) from jsonb_object_keys(s)) = 1
            when s ->> 'kind' = 'member' then
              (select count(*) from jsonb_object_keys(s)) = 4
              and s ? 'wallet_id' and s ? 'member_id' and s ? 'label'
              and jsonb_typeof(s -> 'wallet_id') = 'string'
              and jsonb_typeof(s -> 'member_id') = 'string'
              and jsonb_typeof(s -> 'label') = 'string'
              and (s ->> 'wallet_id') ~ '^[A-Za-z0-9_-]{1,128}$'
              and (s ->> 'member_id') ~ '^[A-Za-z0-9_-]{1,128}$'
              and length(s ->> 'label') between 3 and 320
            else false
          end)
        and count(*) filter (where s ->> 'kind' = 'owner') <= 1
        and count(distinct s ->> 'wallet_id') filter (where s ->> 'kind' = 'member')
          = count(*) filter (where s ->> 'kind' = 'member')
        and count(distinct s ->> 'member_id') filter (where s ->> 'kind' = 'member')
          = count(*) filter (where s ->> 'kind' = 'member')
      from jsonb_array_elements(route) as e(s)
    ), false)
  end
$$;

-- The route's identities alone, labels set aside: what a draft must take
-- from its template whatever Dual lists as a member's email at the time.
create or replace function public.dual_tenant_approval_route_identity(route jsonb)
returns jsonb language sql immutable as $$
  select case
    when route is null or jsonb_typeof(route) <> 'array' then null
    else coalesce(
      (select jsonb_agg(s - 'label' order by n)
       from jsonb_array_elements(route) with ordinality q(s, n)),
      '[]'::jsonb)
  end
$$;

-- The route a template names, beside it, written in the template's own save
-- and never changed. The template row says it is named
-- (named_approval_required), so a missing route, or a rollback to a reader
-- that does not know routes, can never read it as the owner's approval.
create table if not exists public.dual_tenant_template_approval_routes (
  template_id text primary key
    references public.dual_tenant_agreement_templates(id) on delete cascade,
  workspace_id text not null,
  route jsonb not null check (public.dual_tenant_approval_route_ok(route)),
  created_at bigint not null
);

create or replace function public.dual_tenant_template_approval_routes_guard()
returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'dual_tenant_template_approval_routes: a template''s approval route never changes';
  end if;

  if tg_op = 'DELETE' then
    -- Only with its template (a cascade, the template already gone).
    if exists (
      select 1 from public.dual_tenant_agreement_templates t
      where t.id = old.template_id
    ) then
      raise exception 'dual_tenant_template_approval_routes: a template''s approval route is removed only with the template';
    end if;
    return old;
  end if;

  -- Serialized on the template, so a route and a single named approver can
  -- never both be kept for it.
  perform 1 from public.dual_tenant_agreement_templates t
  where t.id = new.template_id
  for update;

  if not exists (
    select 1 from public.dual_tenant_agreement_templates t
    where t.id = new.template_id
      and t.workspace_id = new.workspace_id
      and t.approval_required
      and t.named_approval_required
  ) or exists (
    select 1 from public.dual_tenant_template_approvers a
    where a.template_id = new.template_id
  ) then
    raise exception 'dual_tenant_template_approval_routes: only a named approval template of this workspace, without a single approver, keeps a route';
  end if;

  return new;
end $$;

drop trigger if exists dual_tenant_template_approval_routes_guard on public.dual_tenant_template_approval_routes;
create trigger dual_tenant_template_approval_routes_guard
  before insert or update or delete on public.dual_tenant_template_approval_routes
  for each row execute function public.dual_tenant_template_approval_routes_guard();

-- A single named approver is never added to a template that keeps a route.
create or replace function public.dual_tenant_template_approvers_guard()
returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'dual_tenant_template_approvers: a template''s approver never changes';
  end if;

  perform 1 from public.dual_tenant_agreement_templates t
  where t.id = new.template_id
  for update;

  if not exists (
    select 1 from public.dual_tenant_agreement_templates t
    where t.id = new.template_id
      and t.workspace_id = new.workspace_id
      and t.named_approval_required
  ) then
    raise exception 'dual_tenant_template_approvers: only a template of this workspace that needs approval names an approver';
  end if;

  if exists (
    select 1 from public.dual_tenant_template_approval_routes r
    where r.template_id = new.template_id
  ) then
    raise exception 'dual_tenant_template_approvers: this template keeps an approval route';
  end if;

  return new;
end $$;

-- A draft from such a template: policy route-v1, its route frozen with the
-- draft (approval_route, labels as Dual listed them when it was made). The
-- draft's own row never decides: each step does, in
-- dual_tenant_approval_steps below.
alter table public.dual_tenant_approvals
  add column if not exists approval_route jsonb;
alter table public.dual_tenant_approvals
  drop constraint if exists dual_tenant_approvals_policy_check;
alter table public.dual_tenant_approvals
  add constraint dual_tenant_approvals_policy_check
  check (policy in ('owner-v1', 'member-v1', 'route-v1'));
alter table public.dual_tenant_approvals
  drop constraint if exists dual_tenant_approvals_approver_check;
alter table public.dual_tenant_approvals
  add constraint dual_tenant_approvals_approver_check check (coalesce(
    (policy = 'owner-v1'
      and approver_wallet_id is null and approver_member_id is null
      and approver_label is null and approver_address is null
      and approval_route is null)
    or (policy = 'member-v1'
      and approver_wallet_id is not null
      and approver_member_id is not null
      and approver_label is not null
      and approver_wallet_id ~ '^[A-Za-z0-9_-]{1,128}$'
      and approver_member_id ~ '^[A-Za-z0-9_-]{1,128}$'
      and length(approver_label) between 3 and 320
      and (approver_address is null or approver_address ~ '^0x[0-9a-f]{40}$')
      and (decision is null or approver_address is not null)
      and approval_route is null)
    or (policy = 'route-v1'
      and approver_wallet_id is null and approver_member_id is null
      and approver_label is null and approver_address is null
      and public.dual_tenant_approval_route_ok(approval_route)
      and native_template_id is null and not template_dispatched
      and decision is null and intent is null
      and action_id is null and receipt is null),
    false)
  );

create or replace function public.dual_tenant_approvals_frozen()
returns trigger language plpgsql as $$
begin
  if new.envelope_id is distinct from old.envelope_id
    or new.workspace_id is distinct from old.workspace_id
    or new.policy is distinct from old.policy
    or new.template_id is distinct from old.template_id
    or new.template_sha256 is distinct from old.template_sha256
    or new.native_template_name is distinct from old.native_template_name
    or new.created_at is distinct from old.created_at
    or new.approver_wallet_id is distinct from old.approver_wallet_id
    or new.approver_member_id is distinct from old.approver_member_id
    or new.approver_label is distinct from old.approver_label
    or new.approval_route is distinct from old.approval_route
    or (old.approver_address is not null and new.approver_address is distinct from old.approver_address)
    or (old.native_template_id is not null and new.native_template_id is distinct from old.native_template_id)
    or (old.template_dispatched and not new.template_dispatched)
    or (old.decision is not null and new.decision is distinct from old.decision)
    or (old.intent is not null and new.intent is distinct from old.intent)
    or (old.action_id is not null and new.action_id is distinct from old.action_id)
    or (old.receipt is not null and new.receipt is distinct from old.receipt) then
    raise exception 'dual_tenant_approvals: an approval setting and its decision never change';
  end if;
  return new;
end $$;

-- The draft insert, for every app version: a template that keeps a route
-- makes only route-v1 drafts carrying exactly its route. An earlier release
-- (which reads such a template as needing approval, and knows no route) is
-- refused here rather than seeding an owner or single-member review.
create or replace function public.dual_tenant_approval_source_guard()
returns trigger language plpgsql as $$
declare
  named boolean;
  chosen_wallet text;
  chosen_member text;
  kept_route jsonb;
begin
  select t.named_approval_required, a.wallet_id, a.member_id, r.route
  into named, chosen_wallet, chosen_member, kept_route
  from public.dual_tenant_agreement_templates t
  left join public.dual_tenant_template_approvers a
    on a.template_id = t.id and a.workspace_id = t.workspace_id
  left join public.dual_tenant_template_approval_routes r
    on r.template_id = t.id and r.workspace_id = t.workspace_id
  where t.id = new.template_id and t.workspace_id = new.workspace_id
  for share of t;

  if kept_route is not null then
    if new.policy <> 'route-v1'
      or chosen_wallet is not null
      or public.dual_tenant_approval_route_identity(new.approval_route)
        is distinct from public.dual_tenant_approval_route_identity(kept_route) then
      raise exception 'dual_tenant_approvals: this template requires its approval route';
    end if;
  elsif new.policy = 'route-v1' then
    raise exception 'dual_tenant_approvals: an approval route needs its route template';
  elsif coalesce(named, false) then
    if new.policy <> 'member-v1'
      or chosen_wallet is null
      or chosen_member is null
      or new.approver_wallet_id is distinct from chosen_wallet
      or new.approver_member_id is distinct from chosen_member then
      raise exception 'dual_tenant_approvals: this template requires its assigned member';
    end if;
  elsif new.policy = 'member-v1' then
    raise exception 'dual_tenant_approvals: a member approval needs its named template';
  end if;
  return new;
end $$;

-- One row per step of a route-v1 draft, made with the draft and frozen with
-- it. Each step's decision is minted once, by its own approver's account, on
-- a one-supply template of its own (native_template_name), exactly as an
-- agreement's single decision is: intent committed before the one execute,
-- and only a receipt proven by exact readback kept.
create table if not exists public.dual_tenant_approval_steps (
  envelope_id text not null
    references public.dual_tenant_approvals(envelope_id) on delete cascade,
  step smallint not null check (step between 1 and 5),
  kind text not null check (kind in ('owner', 'member')),
  approver_wallet_id text,
  approver_member_id text,
  approver_label text,
  approver_address text,
  native_template_name text not null unique,
  native_template_id text,
  template_dispatched boolean not null default false,
  decision text check (decision in ('approved', 'rejected')),
  intent jsonb,
  action_id text,
  receipt jsonb,
  created_at bigint not null,
  updated_at bigint not null,
  primary key (envelope_id, step),
  check (native_template_name = 'signudoc-approval-' || envelope_id || '-step-' || step::text),
  check ((decision is null) = (intent is null)),
  check (receipt is null or intent is not null),
  check (coalesce(
    (kind = 'owner'
      and approver_wallet_id is null and approver_member_id is null
      and approver_label is null and approver_address is null)
    or (kind = 'member'
      and approver_wallet_id is not null
      and approver_member_id is not null
      and approver_label is not null
      and approver_wallet_id ~ '^[A-Za-z0-9_-]{1,128}$'
      and approver_member_id ~ '^[A-Za-z0-9_-]{1,128}$'
      and length(approver_label) between 3 and 320
      and (approver_address is null or approver_address ~ '^0x[0-9a-f]{40}$')
      and (decision is null or approver_address is not null)),
    false))
);

-- Distinct approvers: the owner once, each member once, and no account ever
-- deciding two steps of one route.
create unique index if not exists dual_tenant_approval_steps_owner_once
  on public.dual_tenant_approval_steps (envelope_id) where kind = 'owner';
create unique index if not exists dual_tenant_approval_steps_wallet_once
  on public.dual_tenant_approval_steps (envelope_id, approver_wallet_id) where kind = 'member';
create unique index if not exists dual_tenant_approval_steps_member_once
  on public.dual_tenant_approval_steps (envelope_id, approver_member_id) where kind = 'member';
create unique index if not exists dual_tenant_approval_steps_address_once
  on public.dual_tenant_approval_steps (envelope_id, approver_address)
  where approver_address is not null;

create or replace function public.dual_tenant_approval_steps_guard()
returns trigger language plpgsql as $$
declare
  parent public.dual_tenant_approvals%rowtype;
  frozen jsonb;
  earlier record;
begin
  if tg_op = 'DELETE' then
    -- Only with the draft's approval (a cascade, its row already gone).
    if exists (
      select 1 from public.dual_tenant_approvals a
      where a.envelope_id = old.envelope_id
    ) then
      raise exception 'dual_tenant_approval_steps: a step is removed only with its draft';
    end if;
    return old;
  end if;

  if tg_op = 'INSERT' then
    select * into parent from public.dual_tenant_approvals a
    where a.envelope_id = new.envelope_id;
    frozen := case
      when parent.policy = 'route-v1'
        and new.step <= jsonb_array_length(parent.approval_route)
      then parent.approval_route -> (new.step - 1)
    end;

    if frozen is null
      or new.kind is distinct from frozen ->> 'kind'
      or new.approver_wallet_id is distinct from frozen ->> 'wallet_id'
      or new.approver_member_id is distinct from frozen ->> 'member_id'
      or new.approver_label is distinct from frozen ->> 'label'
      or new.approver_address is not null
      or new.native_template_id is not null
      or new.template_dispatched
      or new.decision is not null
      or new.action_id is not null
      or new.receipt is not null then
      raise exception 'dual_tenant_approval_steps: a step is made only as its draft''s route names it, undecided';
    end if;

    return new;
  end if;

  -- UPDATE: the step's identity and every decided value never change.
  if new.envelope_id is distinct from old.envelope_id
    or new.step is distinct from old.step
    or new.kind is distinct from old.kind
    or new.approver_wallet_id is distinct from old.approver_wallet_id
    or new.approver_member_id is distinct from old.approver_member_id
    or new.approver_label is distinct from old.approver_label
    or new.native_template_name is distinct from old.native_template_name
    or new.created_at is distinct from old.created_at
    or (old.approver_address is not null and new.approver_address is distinct from old.approver_address)
    or (old.native_template_id is not null and new.native_template_id is distinct from old.native_template_id)
    or (old.template_dispatched and not new.template_dispatched)
    or (old.decision is not null and new.decision is distinct from old.decision)
    or (old.intent is not null and new.intent is distinct from old.intent)
    or (old.action_id is not null and new.action_id is distinct from old.action_id)
    or (old.receipt is not null and new.receipt is distinct from old.receipt) then
    raise exception 'dual_tenant_approval_steps: a step and its decision never change';
  end if;

  -- In order: a step decides only once every step before it was approved
  -- and that approval kept after exact readback.
  if old.decision is null and new.decision is not null then
    for earlier in
      select s.step, s.decision, s.receipt
      from public.dual_tenant_approval_steps s
      where s.envelope_id = new.envelope_id and s.step < new.step
    loop
      if earlier.decision is distinct from 'approved' or earlier.receipt is null then
        raise exception 'dual_tenant_approval_steps: step % decides only after every earlier step is approved and confirmed', new.step;
      end if;
    end loop;

    if (
      select count(*) from public.dual_tenant_approval_steps s
      where s.envelope_id = new.envelope_id and s.step < new.step
    ) <> new.step - 1 then
      raise exception 'dual_tenant_approval_steps: step % has a missing step before it', new.step;
    end if;
  end if;

  return new;
end $$;

drop trigger if exists dual_tenant_approval_steps_guard on public.dual_tenant_approval_steps;
create trigger dual_tenant_approval_steps_guard
  before insert or update or delete on public.dual_tenant_approval_steps
  for each row execute function public.dual_tenant_approval_steps_guard();

-- At the draft's commit, its route is complete: one step for each the route
-- names, so a draft can never hold part of its route.
create or replace function public.dual_tenant_approval_route_complete()
returns trigger language plpgsql as $$
begin
  if new.policy = 'route-v1' and (
    select count(*) from public.dual_tenant_approval_steps s
    where s.envelope_id = new.envelope_id
  ) <> jsonb_array_length(new.approval_route) then
    raise exception 'dual_tenant_approvals: an approval route is made with every one of its steps';
  end if;
  return null;
end $$;

drop trigger if exists dual_tenant_approval_route_complete on public.dual_tenant_approvals;
create constraint trigger dual_tenant_approval_route_complete
  after insert on public.dual_tenant_approvals
  deferrable initially deferred
  for each row execute function public.dual_tenant_approval_route_complete();
