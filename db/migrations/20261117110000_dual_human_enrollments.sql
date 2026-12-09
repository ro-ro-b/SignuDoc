-- Dual single-agreement mode (src/lib/dual-human): the envelopes that were
-- sent through its gate.
--
-- An envelope with a row here is held back by that mode wherever it is
-- gated (the next signer's turn, the completion emails, the finished files)
-- whatever the environment or the ceremony directory say later: the gates
-- must not open because a setting was lost.
--
-- * completion_released_at: set by the operator's command once the
--   completion is confirmed on Dual. Until then the finished files are not
--   handed out.
-- * buyer_released_at: when the operator's command gave the second signer
--   their turn. Kept for the record.
--
-- Nothing reads or writes this table unless the mode is used.

create table if not exists public.dual_human_enrollments (
  envelope_id text primary key
    references public.envelopes(id) on delete cascade,
  business_ref text not null,
  manifest_sha256 text not null check (length(manifest_sha256) = 64),
  enrolled_at bigint not null default (extract(epoch from now())::bigint),
  buyer_released_at bigint,
  completion_released_at bigint
);
