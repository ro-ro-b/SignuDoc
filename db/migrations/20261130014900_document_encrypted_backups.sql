-- The recovery kit holds the key. The database only binds one exact CID and
-- ciphertext digest to its issued document so reads cannot proxy arbitrary CIDs.
create table public.signudoc_document_encrypted_backups (
  workspace_id text not null,
  reference text not null check (reference ~ '^SDOC-[A-F0-9]{20}$'),
  cid text not null check (cid ~ '^b(afkrei|afybei)[a-h][a-z2-7]{50}[aeimquy4]$'),
  ciphertext_sha256 text not null check (ciphertext_sha256 ~ '^[0-9a-f]{64}$'),
  verified boolean not null default false,
  primary key (workspace_id, reference),
  foreign key (workspace_id, reference)
    references public.signudoc_demo_statements (workspace_id, reference) on delete cascade
);
