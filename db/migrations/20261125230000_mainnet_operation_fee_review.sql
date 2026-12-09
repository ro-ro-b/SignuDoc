-- Separate, private consent for optional paid operations. It cannot stand in
-- for another operation, organization, owner, agreement, deadline or target.
CREATE TABLE public.signudoc_mainnet_operation_fee_reviews (
  workspace_id text NOT NULL REFERENCES public.dual_workspaces(id) ON DELETE CASCADE,
  organization_id text NOT NULL,
  operation text NOT NULL,
  review_sha256 text NOT NULL CHECK (review_sha256 ~ '^[0-9a-f]{64}$'),
  owner_address text NOT NULL,
  wallet_id text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, organization_id, operation, review_sha256)
);
