create table dual_fairfax_cases (
 id uuid primary key, workspace_id text not null references dual_workspaces(id) on delete cascade,
 organization_id text not null, actor text not null, review_sha256 text not null,
 request_sha256 text not null, attempted_at bigint, transaction_id text unique,
 signer_id text, document_id text, source_readback_mac text,
 check ((source_readback_mac is null and signer_id is null and document_id is null) or
        (source_readback_mac is not null and signer_id is not null and document_id is not null and transaction_id is not null)),
 check (transaction_id is null or attempted_at is not null)
);
create table dual_fairfax_actions (
 grant_id uuid not null references dual_fairfax_cases(id) on delete cascade, kind text not null check(kind in ('grant','exercise')),
 actor text not null, snapshot jsonb not null, template_claimed boolean not null default false,
 template_id text, nonce bigint, action_id text, receipt jsonb, primary key(grant_id,kind)
);
