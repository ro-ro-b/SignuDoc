-- Billing usage requires its own client-approved scope.
-- Existing invitations and relationships keep their stored scopes.
alter table public.managed_provider_invitations
  drop constraint managed_provider_invitations_requested_scopes_check,
  add constraint managed_provider_invitations_requested_scopes_check check (
    cardinality(requested_scopes) between 0 and 4
    and array_position(requested_scopes, null) is null
    and requested_scopes <@ array[
      'templates:read', 'handoffs:prepare', 'operations:metadata', 'billing:usage'
    ]::text[]
  );

alter table public.managed_provider_relationships
  drop constraint managed_provider_relationships_scopes_check,
  add constraint managed_provider_relationships_scopes_check check (
    cardinality(scopes) between 0 and 4
    and array_position(scopes, null) is null
    and scopes <@ array[
      'templates:read', 'handoffs:prepare', 'operations:metadata', 'billing:usage'
    ]::text[]
  );
