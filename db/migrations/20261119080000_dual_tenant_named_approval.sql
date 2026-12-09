-- Named approvals. A template that needs approval may name one accepted
-- member of the workspace's organization, instead of its owner, to approve
-- or reject each agreement drafted from it. Additive only: templates,
-- drafts, manifests and receipts made before keep their exact bytes, every
-- owner-v1 row reads exactly as it did, and a template without an approver
-- row is the owner-approval template it always was.

-- Keep a discriminator on the parent so a missing assignment, or a
-- rollback to an earlier reader, cannot substitute the owner.
alter table public.dual_tenant_agreement_templates
  add column if not exists named_approval_required boolean not null default false
  check (not named_approval_required or approval_required);

-- The approver a template names, kept beside the template so the template's
-- own row (and every digest made of it) is unchanged. Written in the
-- template's own save, for a template that needs approval, and never
-- changed: the Dual wallet and membership the owner chose from the roster
-- Dual listed at that save, and the member's email as Dual listed it.
create table if not exists public.dual_tenant_template_approvers (
  template_id text primary key
    references public.dual_tenant_agreement_templates(id) on delete cascade,
  workspace_id text not null,
  wallet_id text not null check (wallet_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  member_id text not null check (member_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  label text not null check (length(label) between 3 and 320),
  created_at bigint not null
);

create or replace function public.dual_tenant_template_approvers_guard()
returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'dual_tenant_template_approvers: a template''s approver never changes';
  end if;
  if not exists (
    select 1 from public.dual_tenant_agreement_templates t
    where t.id = new.template_id
      and t.workspace_id = new.workspace_id
      and t.named_approval_required
  ) then
    raise exception 'dual_tenant_template_approvers: only a template of this workspace that needs approval names an approver';
  end if;
  return new;
end $$;

drop trigger if exists dual_tenant_template_approvers_guard on public.dual_tenant_template_approvers;
create trigger dual_tenant_template_approvers_guard
  before insert or update on public.dual_tenant_template_approvers
  for each row execute function public.dual_tenant_template_approvers_guard();

-- A draft from such a template: policy member-v1, its approver frozen with
-- the draft. The approver's account address is not chosen by anyone: it is
-- kept once, when the member's own session proves it at their decision,
-- before anything is written on Dual, and never changed after.
alter table public.dual_tenant_approvals
  drop constraint if exists dual_tenant_approvals_policy_check;
alter table public.dual_tenant_approvals
  add constraint dual_tenant_approvals_policy_check
  check (policy in ('owner-v1', 'member-v1'));
alter table public.dual_tenant_approvals
  add column if not exists approver_wallet_id text,
  add column if not exists approver_member_id text,
  add column if not exists approver_label text,
  add column if not exists approver_address text;
alter table public.dual_tenant_approvals
  add constraint dual_tenant_approvals_approver_check check (
    (policy = 'owner-v1'
      and approver_wallet_id is null and approver_member_id is null
      and approver_label is null and approver_address is null)
    or (policy = 'member-v1'
      and approver_wallet_id is not null
      and approver_member_id is not null
      and approver_label is not null
      and approver_wallet_id ~ '^[A-Za-z0-9_-]{1,128}$'
      and approver_member_id ~ '^[A-Za-z0-9_-]{1,128}$'
      and length(approver_label) between 3 and 320
      and (approver_address is null or approver_address ~ '^0x[0-9a-f]{40}$')
      and (decision is null or approver_address is not null))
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

-- Guard the draft insert even for a previous app version, which would
-- otherwise see approval_required and silently create a self-review draft.
create or replace function public.dual_tenant_approval_source_guard()
returns trigger language plpgsql as $$
declare
  named boolean;
  chosen_wallet text;
  chosen_member text;
begin
  select t.named_approval_required, a.wallet_id, a.member_id
  into named, chosen_wallet, chosen_member
  from public.dual_tenant_agreement_templates t
  left join public.dual_tenant_template_approvers a
    on a.template_id = t.id and a.workspace_id = t.workspace_id
  where t.id = new.template_id and t.workspace_id = new.workspace_id
  for share of t;

  if coalesce(named, false) then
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

drop trigger if exists dual_tenant_approval_source_guard on public.dual_tenant_approvals;
create trigger dual_tenant_approval_source_guard
  before insert on public.dual_tenant_approvals
  for each row execute function public.dual_tenant_approval_source_guard();
