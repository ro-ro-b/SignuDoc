-- Reserve a workspace command before calling any domain service. A lost
-- response may be inspected or replayed, but never dispatches the command twice.
CREATE TABLE public.signudoc_mcp_workspace_requests (
  workspace_id text NOT NULL REFERENCES public.dual_workspaces(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  tool text NOT NULL,
  intent_hash text NOT NULL CHECK (intent_hash ~ '^[0-9a-f]{64}$'),
  outcome jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, request_id)
);
