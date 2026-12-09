CREATE TABLE docusign_draft_imports (
  workspace_id text NOT NULL REFERENCES dual_workspaces(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  input_hash text NOT NULL,
  envelope_id text NOT NULL UNIQUE REFERENCES envelopes(id) ON DELETE CASCADE,
  PRIMARY KEY (workspace_id, request_id)
);
