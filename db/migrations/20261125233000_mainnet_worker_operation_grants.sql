-- Durable owner consent for a worker-owned native operation. A grant is
-- deliberately target and digest specific: it is not a wallet-wide write
-- permission and cannot be reused after its reviewed action allowance ends.
CREATE TABLE public.signudoc_mainnet_worker_operation_grants (
  workspace_id text NOT NULL REFERENCES public.dual_workspaces(id) ON DELETE CASCADE,
  organization_id text NOT NULL,
  operation text NOT NULL,
  target_id text NOT NULL,
  intent_sha256 text NOT NULL CHECK (intent_sha256 ~ '^[0-9a-f]{64}$'),
  owner_address text NOT NULL,
  wallet_id text NOT NULL,
  expires_at bigint NOT NULL,
  max_native_actions integer NOT NULL CHECK (max_native_actions > 0 AND max_native_actions <= 4),
  consumed_native_actions integer NOT NULL DEFAULT 0 CHECK (consumed_native_actions >= 0),
  approved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, organization_id, operation, target_id, intent_sha256),
  CHECK (consumed_native_actions <= max_native_actions)
);
