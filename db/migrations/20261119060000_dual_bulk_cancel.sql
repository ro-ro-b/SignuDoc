-- Cancellation intent survives uncertain native writes and blocks every advance.
ALTER TABLE dual_bulk_batches
  ADD COLUMN cancel_requested_at bigint,
  ADD COLUMN cancelled_at bigint,
  ADD COLUMN cancel_authorization jsonb,
  ADD CONSTRAINT dual_bulk_cancel_confirmed_requires_intent
    CHECK (cancelled_at IS NULL OR cancel_requested_at IS NOT NULL);
