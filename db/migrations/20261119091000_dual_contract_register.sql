-- The signed agreement register (src/lib/dual-contracts): obligations and
-- renewals of a workspace's completed, published agreements. Additive only;
-- nothing that exists changes.
--
-- dual_contract_items: one row per obligation or renewal of one agreement.
--   agreement_*      what the item is bound to, from the agreement's proven
--                    public record when it was opened: its object, its
--                    completing action and its sealed PDF's SHA-256. Every
--                    change proves the agreement again and must find these.
--   title, due_on    private; Dual holds only terms_sha256, a digest salted
--                    with terms_salt (which never leaves this table), of the
--                    item, its revision, its title and its due date
--   template_*       the item's own one-supply template in the owner's
--                    organization: a private mint and an update under Dual's
--                    owner rule, created once (template_dispatched) and found
--                    again by its exact name, never made twice
--   object_id        the item's one object: minted when it is opened, updated
--                    by the owner's own account when rescheduled or closed
--   title, due_on, status, revision, current_receipt
--                    the item as last confirmed on Dual by exact readback;
--                    revision 0 while its opening is not confirmed
--   pending_revision an intent committed and not yet confirmed. It blocks any
--                    other change until reading back settles it.
--   request_id       the opening form's own id, so that the same submission
--                    pressed twice opens one item
--
-- dual_contract_item_writes: the send-once journal. One row per attempt at
-- one revision, committed before its single execute and never sent again;
-- an uncertain outcome is only read back. not_applied only when Dual
-- definitely refused it, or another action of the owner's account settled at
-- its number. receipt is kept once the revision reads back exactly.
--
-- dual_contract_proofs: each agreement's last proof (the public record, the
-- sealed PDF's SHA-256 and fresh public Dual reads), shown in the register's
-- list. A cache for display only: every change proves the agreement again.
--
-- Every row cascades from its envelope, so workspace retention removes an
-- agreement's items, their terms and salts with the agreement itself.

create table if not exists public.dual_contract_items (
  id text primary key check (id ~ '^[0-9a-f]{32}$'),
  envelope_id text not null references public.envelopes(id) on delete cascade,
  workspace_id text not null,
  organization_id text not null check (organization_id ~ '^[0-9a-f]{24}$'),
  owner_address text not null check (owner_address ~ '^0x[0-9a-f]{40}$'),
  business_ref text not null check (business_ref ~ '^SDT-[0-9A-Z]{12}$'),
  agreement_object_id text not null check (agreement_object_id ~ '^[0-9a-f]{24}$'),
  agreement_action_id text not null check (agreement_action_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  agreement_final_sha256 text not null check (agreement_final_sha256 ~ '^[0-9a-f]{64}$'),
  request_id text not null
    check (request_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  kind text not null check (kind in ('obligation', 'renewal')),
  terms_salt text not null check (terms_salt ~ '^[0-9a-f]{64}$'),
  template_name text not null unique check (template_name ~ '^sd-contract-item-[0-9a-f]{32}$'),
  template_id text check (template_id is null or template_id ~ '^[0-9a-f]{24}$'),
  template_dispatched boolean not null default false,
  object_id text check (object_id is null or object_id ~ '^[0-9a-f]{24}$'),
  title text check (title is null or char_length(title) between 1 and 160),
  due_on text check (due_on is null or due_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  status text check (status is null or status in ('open', 'closed')),
  revision integer not null default 0 check (revision between 0 and 24),
  current_receipt jsonb,
  pending_revision integer
    check (pending_revision is null or pending_revision = revision + 1),
  created_at bigint not null,
  updated_at bigint not null,
  unique (envelope_id, request_id),
  check ((revision = 0) = (current_receipt is null)),
  check ((revision = 0) = (status is null)),
  check ((revision = 0) = (title is null)),
  check ((revision = 0) = (due_on is null)),
  check (revision = 0 or object_id is not null)
);

create index if not exists dual_contract_items_envelope_idx
  on public.dual_contract_items (envelope_id, created_at, id);

create index if not exists dual_contract_items_due_idx
  on public.dual_contract_items (workspace_id, due_on, id)
  where status = 'open';

create table if not exists public.dual_contract_item_writes (
  item_id text not null
    references public.dual_contract_items(id) on delete cascade,
  revision integer not null check (revision between 1 and 24),
  attempt integer not null check (attempt > 0),
  transition text not null check (transition in ('opened', 'rescheduled', 'closed')),
  title text not null check (char_length(title) between 1 and 160),
  due_on text not null check (due_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  status text not null check (status in ('open', 'closed')),
  intent jsonb not null,
  action_id text,
  receipt jsonb,
  state text not null check (state in ('intent', 'pending', 'confirmed', 'not_applied')),
  last_problem text,
  created_at bigint not null,
  updated_at bigint not null,
  primary key (item_id, revision, attempt),
  check ((state = 'confirmed') = (receipt is not null))
);

-- At most one live attempt per revision: anything but a settled refusal.
create unique index if not exists dual_contract_item_writes_live_idx
  on public.dual_contract_item_writes (item_id, revision)
  where state <> 'not_applied';

create table if not exists public.dual_contract_proofs (
  envelope_id text primary key references public.envelopes(id) on delete cascade,
  workspace_id text not null,
  outcome text not null check (outcome in ('pass', 'fail', 'behind', 'unavailable')),
  checks jsonb not null,
  checked_at bigint not null
);
