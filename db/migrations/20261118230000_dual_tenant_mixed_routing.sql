-- Mixed role groups are explicit: mixed:1,1,2. Prior values/bytes stay unchanged.
-- The plan is also carried as routing_plan in native Dual snapshots.
create or replace function public.signudoc_valid_mixed_routing(value text)
returns boolean language plpgsql immutable as $$
declare groups integer[]; i integer;
begin
  if value !~ '^mixed:[1-9](,(10|[1-9])){0,9}$' then return false; end if;
  groups := string_to_array(substring(value from 7), ',')::integer[];
  if groups[1] <> 1 then return false; end if;
  for i in 2..array_length(groups, 1) loop
    if groups[i] < groups[i-1] or groups[i] > groups[i-1]+1 then return false; end if;
  end loop;
  return true;
end $$;

alter table public.envelopes drop constraint envelopes_tenant_routing_check;
alter table public.envelopes add constraint envelopes_tenant_routing_check check (
  tenant_routing = 'ordered' or (workspace_id is not null and tenant_record_version = 2
  and (tenant_routing = 'parallel' or public.signudoc_valid_mixed_routing(tenant_routing)))
);
alter table public.dual_tenant_agreement_templates drop constraint dual_tenant_agreement_templates_routing_check;
alter table public.dual_tenant_agreement_templates add constraint dual_tenant_agreement_templates_routing_check check (
  routing = 'ordered' or (tenant_record_version = 2 and (routing = 'parallel' or
    (public.signudoc_valid_mixed_routing(routing) and array_length(string_to_array(substring(routing from 7), ','), 1) = jsonb_array_length(roles))))
);
alter table public.dual_tenant_invitations drop constraint dual_tenant_invitations_predecessor_check;
alter table public.dual_tenant_invitations add constraint dual_tenant_invitations_predecessor_check check (
  (routing = 'ordered' and ((position = 1 and predecessor_step = 'issued') or (position > 1 and predecessor_step = 'signed_' || (position - 1)::text)))
  or (routing = 'parallel' and predecessor_step = 'issued')
  or (public.signudoc_valid_mixed_routing(routing) and position <= array_length(string_to_array(substring(routing from 7), ','), 1)
    and predecessor_step = case when array_position(string_to_array(substring(routing from 7), ','), (string_to_array(substring(routing from 7), ','))[position]) = 1 then 'issued'
    else 'signed_' || (array_position(string_to_array(substring(routing from 7), ','), (string_to_array(substring(routing from 7), ','))[position]) - 1)::text end)
);
