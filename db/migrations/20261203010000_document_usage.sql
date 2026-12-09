-- Source versions and exact, buyer-private uses on SignuDoc Agents Sandbox.
-- The supplier can contribute a replacement only to the source explicitly shared.
create table public.agent_quote_sources (
  id uuid primary key,
  buyer_id text not null references public.dual_workspaces(id), buyer_org text not null, buyer_wallet text not null,
  supplier_id text not null references public.dual_workspaces(id), supplier_org text not null, supplier_wallet text not null,
  reference text not null, original_sha256 text not null check (original_sha256 ~ '^[a-f0-9]{64}$'),
  unique(buyer_id,original_sha256), check(buyer_id<>supplier_id and buyer_org<>supplier_org and buyer_wallet<>supplier_wallet)
);
create index agent_quote_supplier_idx on public.agent_quote_sources(supplier_id);
create table public.agent_quote_source_versions (
  source_id uuid not null references public.agent_quote_sources(id),
  version integer not null check(version>0), operation_id uuid,
  sha256 text not null check(sha256 ~ '^[a-f0-9]{64}$'),
  filename text not null, contents bytea not null check(octet_length(contents) between 1 and 2097152),
  terms jsonb not null, created_at timestamptz not null default now(),
  primary key(source_id,version), unique(source_id,operation_id), unique(source_id,sha256),
  check ((version=1)=(operation_id is null))
);
create table public.agent_quote_source_uses (
  source_id uuid not null, reviewed_version integer not null default 1 check(reviewed_version=1),
  request_id uuid not null references public.agent_receiving_requests(id),
  draft_sha256 text not null check(draft_sha256 ~ '^[a-f0-9]{64}$'),
  required_delivery_date date not null, comparison jsonb not null, review jsonb not null,
  primary key(source_id,request_id),
  foreign key(source_id,reviewed_version) references public.agent_quote_source_versions(source_id,version)
);
create index agent_quote_use_request_idx on public.agent_quote_source_uses(request_id);
alter table public.agent_quote_sources enable row level security;
alter table public.agent_quote_source_versions enable row level security;
alter table public.agent_quote_source_uses enable row level security;
