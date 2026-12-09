-- Keep consumed import requests after a draft is deleted so stale retries cannot restore it.
ALTER TABLE docusign_draft_imports
  DROP CONSTRAINT docusign_draft_imports_envelope_id_fkey,
  ALTER COLUMN envelope_id DROP NOT NULL,
  ADD CONSTRAINT docusign_draft_imports_envelope_id_fkey
    FOREIGN KEY (envelope_id) REFERENCES envelopes(id) ON DELETE SET NULL;
