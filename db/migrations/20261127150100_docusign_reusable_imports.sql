-- A retried save can recover the same template even if the first response was lost.
ALTER TABLE docusign_draft_imports ADD COLUMN template_id text;
