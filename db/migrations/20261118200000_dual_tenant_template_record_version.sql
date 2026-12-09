-- Agreement templates of 1 to 10 roles (src/lib/dual-tenant/templates.ts).
-- Additive only: no template, envelope, object or published record is
-- changed, and every template saved before reads exactly as it did.
--
-- dual_tenant_agreement_templates.tenant_record_version: the record version
-- (envelopes.tenant_record_version, 20261118190000_dual_tenant_variable_
-- signers.sql) of the drafts a template makes.
--   1  the default, so every template saved before and every one an older
--      build saves: exactly two roles, making two-guest drafts as before.
--      That includes a template an older build saved from a two-guest
--      version 2 agreement: nothing is inferred from a template's roles.
--   2  1 to 10 roles, making version 2 drafts of as many guests.
-- A template is saved with the record version of the agreement it came
-- from, read while that agreement is held. The app refuses any other value.
--
-- roles: the check that it is an array of exactly two becomes one for its
-- version, two for version 1 and 1 to 10 for version 2.

alter table public.dual_tenant_agreement_templates
  add column if not exists tenant_record_version smallint not null default 1;

alter table public.dual_tenant_agreement_templates
  drop constraint if exists dual_tenant_agreement_templates_record_version_check,
  drop constraint if exists dual_tenant_agreement_templates_roles_check;

alter table public.dual_tenant_agreement_templates
  add constraint dual_tenant_agreement_templates_record_version_check
    check (tenant_record_version in (1, 2)),
  add constraint dual_tenant_agreement_templates_roles_check check (
    case
      when jsonb_typeof(roles) <> 'array' then false
      when tenant_record_version = 1 then jsonb_array_length(roles) = 2
      when tenant_record_version = 2 then jsonb_array_length(roles) between 1 and 10
      else false
    end
  );
