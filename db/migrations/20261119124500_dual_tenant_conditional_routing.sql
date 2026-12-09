-- Templates keep the condition. Agreements keep a concrete, immutable plan.
alter table public.dual_tenant_agreement_templates
  drop constraint dual_tenant_agreement_templates_routing_check;
alter table public.dual_tenant_agreement_templates
  add constraint dual_tenant_agreement_templates_routing_check check (
    routing = 'ordered' or (tenant_record_version = 2 and (
      routing = 'parallel' or
      (public.signudoc_valid_mixed_routing(routing) and
       array_length(string_to_array(substring(routing from 7), ','), 1) = jsonb_array_length(roles)) or
      (routing ~ '^conditional:[1-9][0-9]{0,8}$' and jsonb_array_length(roles) between 2 and 10)
    ))
  );

create table public.dual_tenant_routing_decisions (
  envelope_id text primary key references public.envelopes(id) on delete cascade,
  template_id text not null,
  threshold integer not null check (threshold between 1 and 999999999),
  value integer not null check (value between 0 and 999999999)
);

create function public.signudoc_check_routing_decision() returns trigger language plpgsql as $$
declare
  resolved text;
  selected text;
  role_count integer;
begin
  if tg_op = 'UPDATE' then
    raise exception 'A routing decision is immutable' using errcode = '23514';
  end if;
  select e.tenant_routing, jsonb_array_length(t.roles)
    into selected, role_count
    from public.envelopes e
    join public.dual_tenant_agreement_templates t on t.workspace_id = e.workspace_id
    where e.id = new.envelope_id and e.status = 'draft' and e.tenant_record_version = 2
      and t.id = new.template_id and t.routing = 'conditional:' || new.threshold::text
    for share of t;

  select 'mixed:' || string_agg(case when new.value >= new.threshold then n::text else '1' end, ',' order by n)
    into resolved from generate_series(1, role_count) as roles(n);
  if resolved is null or resolved is distinct from selected then
    raise exception 'The agreement does not match its conditional routing plan' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger dual_tenant_routing_decision_guard
  before insert or update on public.dual_tenant_routing_decisions
  for each row execute function public.signudoc_check_routing_decision();

-- Older servers cannot freeze an agreement that omits its saved decision.
create function public.signudoc_check_routing_manifest() returns trigger language plpgsql as $$
declare decision jsonb;
begin
  select jsonb_build_object('template_id', d.template_id, 'threshold', d.threshold, 'value', d.value)
    into decision from public.dual_tenant_routing_decisions d where d.envelope_id = new.envelope_id;
  if decision is not null and decision is distinct from (convert_from(new.manifest, 'UTF8')::jsonb -> 'routing_decision') then
    raise exception 'The recorded manifest omits or changes its conditional routing decision' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger dual_tenant_routing_manifest_guard
  before insert on public.dual_tenant_agreements
  for each row execute function public.signudoc_check_routing_manifest();
