-- Agreement templates of a Dual workspace (src/lib/dual-tenant/templates.ts):
-- one of the workspace's agreements, kept so it can be started again for two
-- new guests. A table of its own, not rows of public.templates: a local
-- account's queries never read it, and the workspace's never read theirs.
--
-- A template keeps no guest. Its two roles ("First signer", "Second
-- signer", or the sender's own labels) are abstract; the guests who fill
-- them are named when the template is used, and each role's fields become
-- that guest's. Nothing of the agreement it was made from is kept but the
-- document as uploaded and where its fields are: no guest, no value entered,
-- no signature, no audit event, no public reference, no record on Dual and
-- no key.
--
--   source_pdf_key  the template's own private copy of the original PDF,
--                   checked against source_sha256 when made and each time it
--                   is used. Deleting the agreement it came from leaves it.
--   source_sha256   the SHA-256 of that PDF, as the agreement had on record
--   roles           [{ "id": "...", "name": "First signer" }, { ... }] in
--                   signing order
--   fields          placed fields, each with "signerId" naming one of the
--                   roles; checked with the same rules as an envelope's
--
-- Times are milliseconds since the epoch, like the other workspace tables.

create table if not exists public.dual_tenant_agreement_templates (
  id text primary key,
  workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 160),
  source_pdf_key text not null unique,
  source_pdf_filename text not null,
  source_pdf_size_bytes bigint not null check (source_pdf_size_bytes > 0),
  source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
  page_count integer not null check (page_count > 0),
  roles jsonb not null,
  fields jsonb not null,
  created_at bigint not null,
  updated_at bigint not null,
  constraint dual_tenant_agreement_templates_roles_check check (
    case
      when jsonb_typeof(roles) = 'array' then jsonb_array_length(roles) = 2
      else false
    end
  ),
  constraint dual_tenant_agreement_templates_fields_check check (
    jsonb_typeof(fields) = 'array'
  )
);

create index if not exists dual_tenant_agreement_templates_workspace_idx
  on public.dual_tenant_agreement_templates (workspace_id, created_at desc, id);
