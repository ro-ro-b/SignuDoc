-- Retain only the sealed recovery key and provider evidence after both copies
-- have been checked. The upload stage contains the encrypted JSON asset.
create table public.signudoc_retained_pdf_archives (
  network text not null check (network = 'sandbox'),
  workspace_id text not null references public.dual_workspaces(id) on delete restrict,
  organization_id text not null check (organization_id ~ '^[0-9a-f]{24}$'),
  product text not null check (product in ('issued-pdf', 'agents-pdf')),
  resource_id text not null check (char_length(resource_id) between 1 and 256),
  pdf_sha256 text not null check (pdf_sha256 ~ '^[0-9a-f]{64}$'),
  byte_length integer not null check (byte_length > 0),
  ciphertext_sha256 text not null check (ciphertext_sha256 ~ '^[0-9a-f]{64}$'),
  asset_sha256 text not null check (asset_sha256 ~ '^[0-9a-f]{64}$'),
  key_sealed bytea not null,
  staging_asset bytea,
  primary key (network, workspace_id, product, resource_id)
);

create table public.signudoc_retained_pdf_copies (
  network text not null,
  workspace_id text not null,
  product text not null,
  resource_id text not null,
  provider text not null check (provider in ('gcs', 'ipfs')),
  state text not null default 'waiting' check (state in ('waiting', 'pending', 'refused', 'verified')),
  asset_id text check (asset_id ~ '^[0-9a-f]{24}$'),
  ipfs_path text,
  verified_at timestamptz,
  primary key (network, workspace_id, product, resource_id, provider),
  foreign key (network, workspace_id, product, resource_id)
    references public.signudoc_retained_pdf_archives (network, workspace_id, product, resource_id)
    on delete cascade,
  check (asset_id is null or state in ('pending', 'verified')),
  check ((verified_at is not null) = (state = 'verified')),
  check (state <> 'verified' or asset_id is not null),
  check ((ipfs_path is not null) = (state = 'verified' and provider = 'ipfs'))
);
