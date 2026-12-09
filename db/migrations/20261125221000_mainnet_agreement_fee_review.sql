-- One private owner approval covers the standard issued, signature and completion stages.
create table public.signudoc_mainnet_fee_reviews (
  envelope_id text primary key references public.envelopes(id) on delete cascade,
  workspace_id text not null,
  organization_id text not null,
  review_sha256 text not null check (review_sha256 ~ '^[0-9a-f]{64}$'),
  approved_at timestamptz not null default now()
);
