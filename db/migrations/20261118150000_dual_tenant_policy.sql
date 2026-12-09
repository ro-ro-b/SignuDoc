-- The rule each workspace agreement (src/lib/dual-tenant) is recorded under,
-- fixed when the agreement is first recorded on Dual and never changed after.
--
--   legacy           the release before: the template's mint and update both
--                    "private". Every row that release made, and any row an
--                    older build makes after a rollback, gets this default,
--                    so their template, digest, checks and published record
--                    stay exactly as they were.
--   owner-update-v1  mint "private", and update with no access setting of
--                    its own, so Dual's default owner rule applies. The app
--                    names it explicitly on every row it records from now on,
--                    and checks the object's whole public history at every
--                    stage.
--
-- Any other value is refused by the app: nothing is written or released for
-- it. Additive only: no existing row, template or object is changed.

alter table public.dual_tenant_agreements
  add column if not exists policy text not null default 'legacy'
    check (policy ~ '^[a-z0-9-]{1,40}$');
