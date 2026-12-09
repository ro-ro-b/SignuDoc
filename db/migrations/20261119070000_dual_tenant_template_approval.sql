-- Optional owner approval for workspace agreement templates. Additive only:
-- every template saved before reads approval_required = false, and its
-- drafts, manifests and records keep their exact bytes.
alter table public.dual_tenant_agreement_templates
  add column if not exists approval_required boolean not null default false;
alter table public.dual_tenant_agreement_templates
  add constraint dual_tenant_agreement_templates_approval_check
  check (approval_required = false or tenant_record_version = 2);

-- One row per draft made from an approval template, written in the draft's
-- own transaction and immutable from then on. Once the draft is recorded,
-- the owner's approve or reject decision is minted once on a one-supply
-- template of its own; intent is committed before any execute, and only a
-- receipt proven by exact readback is kept.
create table if not exists public.dual_tenant_approvals (
  envelope_id text primary key references public.envelopes(id) on delete cascade,
  workspace_id text not null,
  policy text not null check (policy = 'owner-v1'),
  template_id text not null,
  template_sha256 text not null check (template_sha256 ~ '^[0-9a-f]{64}$'),
  native_template_name text not null unique,
  native_template_id text,
  template_dispatched boolean not null default false,
  decision text check (decision in ('approved', 'rejected')),
  intent jsonb,
  action_id text,
  receipt jsonb,
  created_at bigint not null,
  updated_at bigint not null,
  check ((decision is null) = (intent is null)),
  check (receipt is null or intent is not null)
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

drop trigger if exists dual_tenant_approvals_frozen on public.dual_tenant_approvals;
create trigger dual_tenant_approvals_frozen
  before update on public.dual_tenant_approvals
  for each row execute function public.dual_tenant_approvals_frozen();
