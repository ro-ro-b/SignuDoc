-- Managed service providers (src/lib/managed-provider).
--
-- A provider is a Dual workspace whose organization the operator has listed
-- in SIGNUDOC_MANAGED_PROVIDERS. It works for client workspaces that are
-- owned, end to end, by someone else. Nothing here makes a provider an owner
-- or member of a client's organization, and nothing here holds a client's
-- credential: the provider's reads are server-side reads constrained by one
-- explicit, persisted grant, and anything that writes to a client's
-- agreements is handed to the client's owner to do in their own session.
--
-- Every time is in milliseconds since the epoch, from the server's clock.
--
-- managed_provider_profiles: one per provider workspace, made by its owner.
--
-- managed_provider_invitations: a connection the provider offers. Only the
--   SHA-256 of the one-time code is kept (and its last four characters, to
--   tell codes apart). Nothing is emailed: the provider passes the code on.
--
-- managed_provider_relationships: the grant. Approved by the client
--   workspace's own owner, bound to both organizations, both owner accounts
--   and the network, with explicit scopes, and revocable by the client at
--   any time. Revoked or ended grants are kept as history and never reused.
--
-- managed_provider_packages: a provider's reusable service configuration.
-- managed_provider_package_mappings: which of a client's own templates a
--   package uses for that client, with fingerprints of both at mapping time.
-- managed_provider_handoffs: a draft the provider prepared for a client's
--   owner to review and start. Started only by the client's owner.
-- managed_provider_events: who did what, provider and client actors
--   recorded separately.

create table public.managed_provider_profiles (
  workspace_id text primary key
    references public.dual_workspaces(id) on delete cascade,
  organization_id text not null check (organization_id ~ '^[0-9a-f]{24}$'),
  owner_wallet_id text not null,
  network text not null check (network in ('sandbox', 'mainnet')),
  display_name text not null check (char_length(display_name) between 2 and 80),
  support_contact text
    check (support_contact is null or char_length(support_contact) between 3 and 200),
  created_at bigint not null,
  updated_at bigint not null
);

create table public.managed_provider_invitations (
  id uuid primary key,
  provider_workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  provider_organization_id text not null
    check (provider_organization_id ~ '^[0-9a-f]{24}$'),
  network text not null check (network in ('sandbox', 'mainnet')),
  code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  code_hint text not null check (code_hint ~ '^[A-Z2-9]{4}$'),
  client_label text not null check (char_length(client_label) between 1 and 80),
  requested_scopes text[] not null check (
    cardinality(requested_scopes) between 0 and 3
    and array_position(requested_scopes, null) is null
    and requested_scopes <@ array['templates:read', 'handoffs:prepare', 'operations:metadata']::text[]
  ),
  collaborators text not null check (collaborators in ('owner', 'team')),
  state text not null
    check (state in ('open', 'accepted', 'declined', 'withdrawn')),
  created_by_wallet_id text not null,
  created_at bigint not null,
  expires_at bigint not null
    check (expires_at > created_at and expires_at <= created_at + 1209600000),
  resolved_at bigint,
  check ((state = 'open') = (resolved_at is null))
);

create index managed_provider_invitations_provider_idx
  on public.managed_provider_invitations (provider_workspace_id, created_at desc);

create table public.managed_provider_relationships (
  id uuid primary key,
  network text not null check (network in ('sandbox', 'mainnet')),
  provider_workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  provider_organization_id text not null
    check (provider_organization_id ~ '^[0-9a-f]{24}$'),
  provider_owner_wallet_id text not null,
  client_workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  client_organization_id text not null
    check (client_organization_id ~ '^[0-9a-f]{24}$'),
  client_owner_wallet_id text not null,
  scopes text[] not null check (
    cardinality(scopes) between 0 and 3
    and array_position(scopes, null) is null
    and scopes <@ array['templates:read', 'handoffs:prepare', 'operations:metadata']::text[]
  ),
  collaborators text not null check (collaborators in ('owner', 'team')),
  status text not null check (status in ('active', 'revoked', 'ended')),
  invitation_id uuid not null unique
    references public.managed_provider_invitations(id) on delete cascade,
  approved_at bigint not null,
  approved_by_wallet_id text not null,
  updated_at bigint not null,
  closed_at bigint,
  closed_by_side text check (closed_by_side in ('client', 'provider')),
  closed_by_wallet_id text,
  check (provider_workspace_id <> client_workspace_id),
  check (provider_organization_id <> client_organization_id),
  -- Only the client's own owner approves.
  check (approved_by_wallet_id = client_owner_wallet_id),
  check ((status = 'active') = (closed_at is null)),
  check ((status = 'active') = (closed_by_side is null)),
  check ((status = 'active') = (closed_by_wallet_id is null)),
  check (status <> 'revoked' or closed_by_side = 'client'),
  check (status <> 'ended' or closed_by_side = 'provider')
);

-- One live grant per provider and client; history is kept beside it.
create unique index managed_provider_relationships_one_active_idx
  on public.managed_provider_relationships (provider_workspace_id, client_workspace_id)
  where status = 'active';

create index managed_provider_relationships_provider_idx
  on public.managed_provider_relationships (provider_workspace_id, network, status);

create index managed_provider_relationships_client_idx
  on public.managed_provider_relationships (client_workspace_id, network, status);

create table public.managed_provider_packages (
  id uuid primary key,
  provider_workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  network text not null check (network in ('sandbox', 'mainnet')),
  kind text not null check (kind in ('quote_variation', 'agreement')),
  name text not null check (char_length(name) between 2 and 80),
  description text check (description is null or char_length(description) <= 280),
  brand_label text not null check (char_length(brand_label) between 2 and 60),
  accent text check (accent is null or accent ~ '^#[0-9a-f]{6}$'),
  title_prefix text not null check (char_length(title_prefix) between 2 and 60),
  signing_roles jsonb not null check (
    jsonb_typeof(signing_roles) = 'array'
    and jsonb_array_length(signing_roles) between 1 and 10
  ),
  approval text not null check (approval in ('none', 'required')),
  follow_up_after_days integer not null check (follow_up_after_days between 1 and 14),
  expire_after_days integer not null
    check (expire_after_days between 2 and 30 and expire_after_days > follow_up_after_days),
  signing_period_days integer not null check (signing_period_days in (1, 3, 7, 14, 30, 60)),
  version integer not null default 1 check (version >= 1),
  archived_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);

create unique index managed_provider_packages_name_idx
  on public.managed_provider_packages (provider_workspace_id, lower(name))
  where archived_at is null;

create table public.managed_provider_package_mappings (
  package_id uuid not null
    references public.managed_provider_packages(id) on delete cascade,
  relationship_id uuid not null
    references public.managed_provider_relationships(id) on delete cascade,
  client_workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  template_id text not null
    references public.dual_tenant_agreement_templates(id) on delete cascade,
  template_name text not null,
  template_fingerprint text not null check (template_fingerprint ~ '^[0-9a-f]{64}$'),
  roles_fingerprint text not null check (roles_fingerprint ~ '^[0-9a-f]{64}$'),
  role_names jsonb not null check (jsonb_typeof(role_names) = 'array'),
  mapped_at bigint not null,
  mapped_by_wallet_id text not null,
  primary key (package_id, relationship_id)
);

create table public.managed_provider_handoffs (
  id uuid primary key,
  relationship_id uuid not null
    references public.managed_provider_relationships(id) on delete cascade,
  provider_workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  client_workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  network text not null check (network in ('sandbox', 'mainnet')),
  package_id uuid references public.managed_provider_packages(id) on delete set null,
  -- What the package said when the handoff was prepared, shown as such.
  package_snapshot jsonb not null check (jsonb_typeof(package_snapshot) = 'object'),
  template_id text not null,
  template_fingerprint text not null check (template_fingerprint ~ '^[0-9a-f]{64}$'),
  title text not null check (char_length(title) between 1 and 160),
  reference text check (reference is null or char_length(reference) between 1 and 32),
  note text check (note is null or char_length(note) <= 500),
  state text not null
    check (state in ('ready', 'started', 'dismissed', 'cancelled')),
  prepared_at bigint not null,
  prepared_by_wallet_id text not null,
  prepared_by_role text not null check (prepared_by_role in ('owner', 'member')),
  follow_up_at bigint not null check (follow_up_at > prepared_at),
  expires_at bigint not null check (expires_at > follow_up_at),
  resolved_at bigint,
  resolved_by_side text check (resolved_by_side in ('client', 'provider')),
  resolved_by_wallet_id text,
  envelope_id text unique references public.envelopes(id) on delete set null,
  check ((state = 'ready') = (resolved_at is null)),
  check (state <> 'started' or resolved_by_side = 'client'),
  check (state = 'started' or envelope_id is null)
);

create index managed_provider_handoffs_client_idx
  on public.managed_provider_handoffs (client_workspace_id, network, prepared_at desc);

create index managed_provider_handoffs_relationship_idx
  on public.managed_provider_handoffs (relationship_id, prepared_at desc);

create table public.managed_provider_events (
  id bigserial primary key,
  network text not null check (network in ('sandbox', 'mainnet')),
  provider_workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  client_workspace_id text
    references public.dual_workspaces(id) on delete cascade,
  relationship_id uuid,
  kind text not null check (kind in (
    'profile_saved',
    'invitation_created',
    'invitation_withdrawn',
    'invitation_declined',
    'grant_approved',
    'grant_narrowed',
    'grant_revoked',
    'relationship_ended',
    'package_created',
    'package_updated',
    'package_archived',
    'package_mapped',
    'package_unmapped',
    'handoff_prepared',
    'handoff_started',
    'handoff_dismissed',
    'handoff_cancelled'
  )),
  actor_side text not null check (actor_side in ('provider', 'client')),
  actor_workspace_id text not null,
  actor_wallet_id text not null,
  actor_role text not null check (actor_role in ('owner', 'member')),
  actor_email text,
  subject_id text,
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object'),
  at bigint not null,
  -- A client actor is always the client's side of a relationship.
  check (actor_side = 'provider' or (client_workspace_id is not null and actor_workspace_id = client_workspace_id)),
  check (actor_side = 'client' or actor_workspace_id = provider_workspace_id)
);

create index managed_provider_events_provider_idx
  on public.managed_provider_events (provider_workspace_id, at desc);

create index managed_provider_events_client_idx
  on public.managed_provider_events (client_workspace_id, at desc)
  where client_workspace_id is not null;
