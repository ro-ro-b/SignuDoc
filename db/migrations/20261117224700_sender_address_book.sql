-- The sender's own address book: people they send to often, kept only
-- when the sender chooses to save them (nothing is saved automatically from
-- an envelope). Each row belongs to one account, is shown to nobody else,
-- and goes when the account does.
--
-- An address appears once per account, however it is capitalised.

create table if not exists public.sender_contacts (
  id text primary key,
  user_id text not null references public."user"(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 120),
  email text not null check (length(btrim(email)) between 3 and 320),
  organization text
    check (organization is null or length(btrim(organization)) between 1 and 120),
  created_at bigint not null default (extract(epoch from now())::bigint),
  updated_at bigint not null default (extract(epoch from now())::bigint)
);

create unique index if not exists idx_sender_contacts_user_email
  on public.sender_contacts (user_id, lower(email));

create index if not exists idx_sender_contacts_user_name
  on public.sender_contacts (user_id, lower(name), id);
