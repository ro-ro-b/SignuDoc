-- Parallel signing for workspace agreement templates (src/lib/dual-tenant).
-- Additive only: no existing row, template, object, manifest or published
-- record is changed, and every row made before (or by an older build after a
-- rollback) reads exactly as it did: ordered.
--
-- How the guests of a workspace agreement are invited:
--   ordered   the default, and every agreement and template before this
--             one: the first guest at Send, each next guest once Dual
--             confirms the signature before theirs.
--   parallel  every guest at Send, together, on the one issued record Dual
--             confirmed; they sign in any order. Only for record version 2
--             (owner-update-v2). The roles' labels and places decide whose
--             fields are whose, never when they sign. Dual still records the
--             signatures in role order (signed_1 … signed_N), whatever order
--             they came in.
--
-- dual_tenant_agreement_templates.routing: the routing chosen when the
-- template was saved; parallel only for a version 2 template.
--
-- envelopes.tenant_routing: the routing a workspace draft was made with (from
-- its template). Local accounts' envelopes keep the default and never read
-- it. "Record on Dual" freezes it into the agreement's private manifest
-- (parallel only; an ordered manifest names no routing, so every one made
-- before builds again byte for byte), and the app refuses an agreement whose
-- manifest and draft disagree.
--
-- dual_tenant_invitations.routing: the routing a guest's turn was given
-- under. The predecessor check becomes one per routing: ordered as before
-- (the mint for the first guest, signed_(position - 1) for every other);
-- parallel, the mint for every guest.
--
-- signers.parallel_turn: true only on a guest whose turn the sending
-- transaction of a parallel agreement gave (invitations.ts, activateTurn),
-- with every other guest's; false for every other signer, ever. The first
-- migration's idx_signers_single_notified (at most one signer of an envelope
-- notified at a time) is rebuilt to leave out only those guests, so an
-- ordered envelope, a local account's included, still has at most one
-- signer whose turn it is. Rebuilt in this migration's own transaction:
-- there is never a moment without it, and the column is there exactly when
-- the rebuilt index is (store.ts, tenantRoutingColumnsExist, asks for it).

alter table public.signers
  add column if not exists parallel_turn boolean not null default false;

drop index if exists public.idx_signers_single_notified;

create unique index idx_signers_single_notified
  on public.signers(envelope_id)
  where status = 'notified' and not parallel_turn;

alter table public.envelopes
  add column if not exists tenant_routing text not null default 'ordered';

alter table public.envelopes
  drop constraint if exists envelopes_tenant_routing_check;

alter table public.envelopes
  add constraint envelopes_tenant_routing_check check (
    tenant_routing = 'ordered'
    or (
      tenant_routing = 'parallel'
      and workspace_id is not null
      and tenant_record_version = 2
    )
  );

alter table public.dual_tenant_agreement_templates
  add column if not exists routing text not null default 'ordered';

alter table public.dual_tenant_agreement_templates
  drop constraint if exists dual_tenant_agreement_templates_routing_check;

alter table public.dual_tenant_agreement_templates
  add constraint dual_tenant_agreement_templates_routing_check check (
    routing = 'ordered'
    or (routing = 'parallel' and tenant_record_version = 2)
  );

alter table public.dual_tenant_invitations
  add column if not exists routing text not null default 'ordered';

-- The predecessor check was made inline with the table, so it is found by
-- what it checks rather than by a name Postgres gave it.
do $$
declare
  existing record;
begin
  for existing in
    select conname from pg_constraint
    where conrelid = 'public.dual_tenant_invitations'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) like '%predecessor_step%'
  loop
    execute format(
      'alter table public.dual_tenant_invitations drop constraint %I',
      existing.conname
    );
  end loop;
end
$$;

alter table public.dual_tenant_invitations
  add constraint dual_tenant_invitations_predecessor_check check (
    (
      routing = 'ordered'
      and (
        (position = 1 and predecessor_step = 'issued')
        or (position > 1 and predecessor_step = 'signed_' || (position - 1)::text)
      )
    )
    or (routing = 'parallel' and predecessor_step = 'issued')
  );
