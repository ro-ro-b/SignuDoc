CREATE TABLE public.dual_tenant_agreement_kickoffs (
  envelope_id text PRIMARY KEY REFERENCES public.dual_tenant_agreements(envelope_id) ON DELETE CASCADE,
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  network text NOT NULL CHECK (network IN ('sandbox', 'mainnet')),
  expires_in_days integer CHECK (expires_in_days BETWEEN 1 AND 60),
  closure_deadline bigint CHECK (closure_deadline > 0),
  closure_window text CHECK (closure_window = 'sandbox-five-minutes'),
  consented_at bigint NOT NULL,
  permitted_use_version text NOT NULL,
  last_checked_at bigint NOT NULL,
  started_at bigint,
  hold text CHECK (hold IN ('authority', 'closure', 'deadline', 'issuance', 'proof', 'rejected')),
  CHECK ((expires_in_days IS NOT NULL) <> (closure_window IS NOT NULL)),
  CHECK (closure_window IS NULL OR (network = 'sandbox' AND closure_deadline IS NOT NULL))
);

CREATE INDEX dual_tenant_agreement_kickoffs_due
  ON public.dual_tenant_agreement_kickoffs(last_checked_at, envelope_id);
