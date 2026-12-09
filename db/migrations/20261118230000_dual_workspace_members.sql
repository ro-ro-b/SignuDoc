-- Teammates in a Dual workspace (src/lib/dual-workspace/members.ts).
--
-- A teammate signs in to the SAME workspace row as its owner: the row, its
-- owner account, address and organization never change, and nothing here
-- grants access on its own. A member session is let in only while Dual,
-- asked with the member's own token on each request, says that account is
-- an accepted "member" of exactly that organization.
--
-- dual_workspace_sessions.role
--   owner   the workspace's own account, as every session was before
--   member  a teammate who joined by invitation (never the owner's account)
--
-- dual_workspace_invites: each invitation the owner sent from here. Recorded
-- as dispatched before its single POST and never sent again; at most one
-- open (dispatched or uncertain) per address and workspace. An uncertain one
-- is settled by reading the organization's members.
--
-- dual_workspace_joins: each invitation link presented here, keyed by the
-- SHA-256 of its organization and member ids. Never the link or its token.
-- Recorded before the one GET that accepts it, so a link is never sent to
-- Dual twice from here; only one Dual definitely did not process
-- (not_applied) may be tried again.

alter table public.dual_workspace_sessions
  add column if not exists role text not null default 'owner'
    check (role in ('owner', 'member'));

create table if not exists public.dual_workspace_invites (
  id text primary key,
  workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  organization_id text not null check (organization_id ~ '^[0-9a-f]{24}$'),
  email text not null check (char_length(email) between 3 and 320),
  state text not null
    check (state in ('dispatched', 'sent', 'uncertain', 'refused', 'not_applied')),
  member_id text check (member_id is null or member_id ~ '^[0-9a-f]{24}$'),
  http_status integer,
  dispatched_at bigint not null,
  resolved_at bigint,
  updated_at bigint not null
);

create unique index if not exists dual_workspace_invites_one_open_idx
  on public.dual_workspace_invites (workspace_id, email)
  where state in ('dispatched', 'uncertain');

create index if not exists dual_workspace_invites_workspace_idx
  on public.dual_workspace_invites (workspace_id, dispatched_at desc);

create table if not exists public.dual_workspace_joins (
  link_key text primary key check (link_key ~ '^[0-9a-f]{64}$'),
  workspace_id text not null
    references public.dual_workspaces(id) on delete cascade,
  state text not null
    check (state in ('dispatched', 'accepted', 'refused', 'uncertain', 'not_applied')),
  http_status integer,
  dispatched_at bigint not null,
  resolved_at bigint
);
