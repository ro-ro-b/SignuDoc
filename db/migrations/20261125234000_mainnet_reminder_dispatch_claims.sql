ALTER TABLE public.signudoc_mainnet_worker_operation_grants
  ADD COLUMN revoked_at timestamptz,
  ADD COLUMN dispatched_stages text[] NOT NULL DEFAULT '{}';

-- A reservation survives process loss and uncertain network outcomes. Only the
-- original native journal may reconcile it; approving again never resets it.
ALTER TABLE public.signudoc_mainnet_worker_operation_grants
  ADD CONSTRAINT worker_dispatch_count CHECK
    (cardinality(dispatched_stages) = consumed_native_actions);
