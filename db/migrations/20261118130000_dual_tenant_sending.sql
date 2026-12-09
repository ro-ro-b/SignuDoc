-- Tenant sending (src/lib/dual-tenant): a Dual workspace sends one PDF to
-- two guests in turn, and every step is recorded on that workspace's own
-- Dual Sandbox organization, under a template and object it creates there.
--
-- envelopes.workspace_id: an envelope belongs to exactly one local account
-- (user_id) or exactly one workspace (workspace_id), never both and never
-- neither. Every query of a local account filters on user_id, so a
-- workspace's envelopes are invisible to local accounts and the other way
-- round. Nothing links a workspace to a local account by email.
--
-- dual_tenant_agreements: one row per workspace envelope recorded on Dual.
--   business_ref       random, public, says nothing about anyone
--   manifest           frozen at "Record on Dual"; private, only its
--                      SHA-256 is public
--   owner_address      the custodial account proved by GET /wallets/me when
--                      the record was made; every object owner and every
--                      action account must be this address
--   template_sha256    digest of the template as created and read back
--   authority_*        the least-privilege Dual API key the app uses for the
--                      writes made after the sender has left (one permission:
--                      ebus.actions create). Its secret is sealed
--                      (AES-256-GCM, bound to this row and its key id) and
--                      cleared when the agreement ends; Dual keeps nothing
--                      but its hash.
--   contact_sealed     the sender's own notification address, sealed
--
-- dual_tenant_writes: the send-once journal. One row per attempt at one
-- write; a row moves from none to intent BEFORE its single request and is
-- never sent again. Writes on the event bus carry an explicit nonce, so a
-- repeated request could never execute twice either.
--   dispatch  none | intent | accepted | rejected | uncertain
--   settled   not_applied when reading proved that nothing happened, so a
--             new attempt may be made; confirmed once read back exactly

alter table public.envelopes
  alter column user_id drop not null;

alter table public.envelopes
  add column if not exists workspace_id text
    references public.dual_workspaces(id) on delete restrict;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'envelopes_exactly_one_owner'
  ) then
    alter table public.envelopes
      add constraint envelopes_exactly_one_owner
      check ((user_id is null) <> (workspace_id is null));
  end if;
end
$$;

create index if not exists idx_envelopes_workspace_created_at
  on public.envelopes (workspace_id, created_at desc)
  where workspace_id is not null;

create table if not exists public.dual_tenant_agreements (
  envelope_id text primary key
    references public.envelopes(id) on delete cascade,
  workspace_id text not null
    references public.dual_workspaces(id) on delete restrict,
  organization_id text not null check (organization_id ~ '^[0-9a-f]{24}$'),
  wallet_id text not null,
  owner_address text not null check (owner_address ~ '^0x[0-9a-f]{40}$'),
  business_ref text not null unique check (business_ref ~ '^SDT-[0-9A-Z]{12}$'),
  template_name text not null unique,
  manifest bytea not null,
  manifest_sha256 text not null check (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
  template_id text check (template_id is null or template_id ~ '^[0-9a-f]{24}$'),
  template_sha256 text check (template_sha256 is null or template_sha256 ~ '^[0-9a-f]{64}$'),
  object_id text check (object_id is null or object_id ~ '^[0-9a-f]{24}$'),
  first_evidence bytea,
  second_evidence bytea,
  contact_sealed bytea,
  seal_key_id text not null,
  authority_key_id text,
  authority_name text,
  authority_sealed bytea,
  authority_expires_at bigint,
  authority_destroyed_at bigint,
  authority_revoked_at bigint,
  sent_at bigint,
  second_released_at bigint,
  completion_released_at bigint,
  completion_emails_sent_at bigint,
  registration text,
  release_problem text,
  created_at bigint not null,
  updated_at bigint not null,
  check (authority_sealed is null or authority_key_id is not null)
);

create index if not exists dual_tenant_agreements_workspace_idx
  on public.dual_tenant_agreements (workspace_id, created_at desc);

create table if not exists public.dual_tenant_writes (
  envelope_id text not null
    references public.dual_tenant_agreements(envelope_id) on delete cascade,
  step text not null
    check (step in (
      'template', 'authority', 'issued', 'first_signed', 'second_signed',
      'completed'
    )),
  attempt integer not null check (attempt > 0),
  credential text not null check (credential in ('session', 'authority')),
  request_sha256 text not null check (request_sha256 ~ '^[0-9a-f]{64}$'),
  snapshot jsonb,
  data_hash text,
  nonce bigint,
  dispatch text not null default 'none'
    check (dispatch in ('none', 'intent', 'accepted', 'rejected', 'uncertain')),
  settled text check (settled is null or settled in ('confirmed', 'not_applied')),
  dispatched_at bigint,
  http_status integer,
  result_id text,
  object_id text,
  confirmed_at bigint,
  facts jsonb,
  last_problem text,
  created_at bigint not null,
  updated_at bigint not null,
  primary key (envelope_id, step, attempt)
);

-- At most one attempt per step may be open (sent or about to be, and not
-- yet settled), whatever the number of tabs, requests or workers.
create unique index if not exists dual_tenant_writes_one_open_idx
  on public.dual_tenant_writes (envelope_id, step)
  where settled is null and dispatch <> 'rejected';
