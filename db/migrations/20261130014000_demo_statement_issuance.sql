-- A request freezes its exact PDF and detached receipt before any Dual write.
-- The owner session is never stored here. These records survive workspace
-- session expiry so that the statement holder can still verify a receipt.
create table public.signudoc_demo_statements (
  workspace_id text not null,
  request_id uuid not null,
  reference text not null unique check (reference ~ '^WCD-[A-F0-9]{20}$'),
  closing_balance_cents integer not null check (closing_balance_cents between 0 and 100000000),
  pdf_bytes bytea not null check (octet_length(pdf_bytes) between 1 and 1048576),
  issuer_key text not null,
  proof jsonb not null check (jsonb_typeof(proof) = 'object'),
  fingerprint text not null unique check (fingerprint ~ '^[0-9a-f]{64}$'),
  template_dispatched boolean not null default false,
  template_id text unique check (template_id ~ '^[0-9a-f]{24}$'),
  mint_nonce bigint check (mint_nonce between 0 and 9007199254740991),
  action_id text unique check (action_id ~ '^[0-9a-f]{24}$'),
  anchor jsonb,
  created_at bigint not null,
  primary key (workspace_id, request_id),
  check (template_id is null or template_dispatched),
  check (mint_nonce is null or template_id is not null),
  check (action_id is null or mint_nonce is not null),
  check (anchor is null or (action_id is not null and jsonb_typeof(anchor) = 'object'))
);

create index signudoc_demo_statements_workspace_recent
  on public.signudoc_demo_statements (workspace_id, created_at desc);

create function public.signudoc_demo_statement_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.workspace_id, new.request_id, new.reference, new.closing_balance_cents, new.pdf_bytes,
      new.issuer_key, new.proof, new.fingerprint, new.created_at)
    is distinct from
     (old.workspace_id, old.request_id, old.reference, old.closing_balance_cents, old.pdf_bytes,
      old.issuer_key, old.proof, old.fingerprint, old.created_at)
    or (old.template_id is not null and new.template_id is distinct from old.template_id)
    or (old.action_id is not null and new.action_id is distinct from old.action_id)
    or (old.anchor is not null and new is distinct from old) then
    raise exception 'The recorded statement issuance is immutable';
  end if;
  return new;
end;
$$;

create trigger signudoc_demo_statement_immutable
  before update on public.signudoc_demo_statements for each row
  execute function public.signudoc_demo_statement_immutable();
