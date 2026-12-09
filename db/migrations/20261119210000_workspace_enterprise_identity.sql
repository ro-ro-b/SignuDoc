-- A policy covers all non-owner members. Keeping the revision on the workspace
-- allows sessions created before activation to see the policy on their next use.
ALTER TABLE public.dual_workspaces ADD COLUMN enterprise_policy jsonb;
CREATE TABLE public.dual_enterprise_sessions (
  session_id text PRIMARY KEY REFERENCES public.dual_workspace_sessions(id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES public.dual_workspaces(id) ON DELETE CASCADE,
  revision uuid NOT NULL,
  wallet_id text NOT NULL,
  subject text NOT NULL,
  state_hash text UNIQUE,
  nonce text,
  verifier text,
  expires_at bigint NOT NULL,
  verified boolean NOT NULL DEFAULT false
);
