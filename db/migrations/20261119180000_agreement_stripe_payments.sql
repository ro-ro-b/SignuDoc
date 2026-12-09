create table dual_agreement_payments (
 id uuid primary key, workspace_id text not null references dual_workspaces(id) on delete cascade,
 envelope_id text not null unique references envelopes(id) on delete cascade,
 payer_id text not null, position smallint not null, amount integer not null check(amount between 100 and 99999999),
 currency text not null check(currency in ('usd','aud','gbp','eur')), account_id text not null,
 terms_salt text not null, draft_digest text not null, created_at bigint not null,
 checkout_attempted_at bigint, return_url text, session_id text unique,
 otp_nonce text, otp_hash text, otp_expires_at bigint, otp_sent_at bigint, otp_attempts integer not null default 0
);
create table dual_payment_actions (
 grant_id uuid not null references dual_agreement_payments(id) on delete cascade,
 kind text not null check(kind='exercise'),actor text not null,snapshot jsonb not null,
 template_claimed boolean not null default false,template_id text,nonce bigint,action_id text,receipt jsonb,
 primary key(grant_id,kind)
);
