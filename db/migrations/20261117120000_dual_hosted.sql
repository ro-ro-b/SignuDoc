-- Dual hosted mode (src/lib/dual-hosted): the durable record of each
-- agreement a hosted install anchors on Dual. Everything the single-agreement
-- mode keeps in a private directory is kept here instead, because a hosted
-- function has no disk of its own.
--
-- dual_hosted_agreements: one row per envelope. The frozen manifest and the
-- signers' evidence are private and stay in this database; only their
-- SHA-256 goes into a public snapshot.
--
-- dual_hosted_stages: one row per stage that has come to exist.
--   dispatch   none      nothing was sent
--              manual    recorded by the operator outside the app (the mint)
--              intent    claimed just before the one execute request
--              accepted | uncertain | rejected   what that request answered
--   A stage whose dispatch is not "none" is never sent again.
--   action_ids   the ids that one request answered with (the originals)
--   confirmed_at set only after the public object, template and action log
--                were read back and matched; action_id is then the one that
--                matched.
--
-- registration: the exact JSON published for the verifier once the
-- completion is released, kept as text so its bytes never change.
--
-- Nothing reads or writes these tables unless DUAL_HOSTED is switched on.

create table if not exists public.dual_hosted_agreements (
  envelope_id text primary key
    references public.envelopes(id) on delete cascade,
  business_ref text not null unique,
  operator_user_id text not null,
  manifest bytea not null,
  manifest_sha256 text not null check (length(manifest_sha256) = 64),
  source_sha256 text not null check (length(source_sha256) = 64),
  object_id text,
  template_id text,
  owner text,
  mint_action_id text,
  supplier_evidence bytea,
  buyer_evidence bytea,
  buyer_released_at bigint,
  completion_released_at bigint,
  completion_emails_sent_at bigint,
  registration text,
  release_problem text,
  created_at bigint not null default (extract(epoch from now())::bigint),
  updated_at bigint not null default (extract(epoch from now())::bigint)
);

create table if not exists public.dual_hosted_stages (
  envelope_id text not null
    references public.dual_hosted_agreements(envelope_id) on delete cascade,
  stage text not null
    check (stage in ('issued', 'supplier_attested', 'buyer_attested', 'completed')),
  snapshot jsonb not null,
  data_hash text not null,
  dispatch text not null default 'none'
    check (dispatch in ('none', 'manual', 'intent', 'accepted', 'uncertain', 'rejected')),
  dispatched_at bigint,
  action_ids jsonb not null default '[]'::jsonb,
  action_id text,
  confirmed_at bigint,
  facts jsonb,
  last_problem text,
  updated_at bigint not null default (extract(epoch from now())::bigint),
  primary key (envelope_id, stage)
);
