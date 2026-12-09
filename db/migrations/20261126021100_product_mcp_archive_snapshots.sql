-- A verified archive evidence export has an observation time. Keep its exact
-- bytes for pagination across stateless requests and simultaneous readers.
-- The table contains public readback evidence only, never recovery keys.
CREATE TABLE public.signudoc_mcp_archive_snapshots (
  workspace_id text NOT NULL REFERENCES public.dual_workspaces(id) ON DELETE CASCADE,
  envelope_id text NOT NULL REFERENCES public.envelopes(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision > 0),
  action_id text NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  evidence bytea NOT NULL CHECK (octet_length(evidence) BETWEEN 1 AND 8388608),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, envelope_id)
);
