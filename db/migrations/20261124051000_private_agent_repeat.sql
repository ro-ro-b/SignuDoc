-- A workspace owner can approve one quote on one new private job.
-- The grant records the accepted source and the precise new brief the owner saw.
create table private_agent_repeat_approvals (
  id uuid primary key,
  workspace_id text not null references dual_workspaces(id) on delete cascade,
  request_id uuid not null,
  source_job_id uuid not null references private_agent_jobs(job_id) on delete cascade,
  source_quote_id uuid not null,
  source_delivery_id uuid not null,
  repeat_job_id uuid unique not null references private_agent_jobs(job_id) on delete cascade,
  owner_wallet_id text not null,
  seller_key text not null,
  approved_brief jsonb not null,
  approved_terms text not null,
  cap_minor integer not null check (cap_minor between 0 and 100000000),
  currency text not null check (currency = 'AUD'),
  deadline timestamptz not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  revoked_at timestamptz,
  consumed_at timestamptz,
  consumed_quote_id uuid,
  committed_minor integer check (committed_minor between 0 and cap_minor),
  unique(workspace_id, request_id),
  foreign key(source_job_id, source_quote_id) references private_agent_job_events(job_id, request_id) on delete cascade,
  foreign key(source_job_id, source_delivery_id) references private_agent_job_events(job_id, request_id) on delete cascade,
  foreign key(repeat_job_id, consumed_quote_id) references private_agent_job_events(job_id, request_id) on delete cascade,
  check (source_job_id <> repeat_job_id),
  check ((consumed_at is null) = (consumed_quote_id is null)),
  check ((consumed_at is null) = (committed_minor is null)),
  check (consumed_at is null or revoked_at is null)
);

create index private_agent_repeat_source_idx on private_agent_repeat_approvals(workspace_id, source_job_id, created_at desc);

create function private_agent_keep_repeat_approval() returns trigger language plpgsql as $$
begin
  if (to_jsonb(new) - array['revoked_at','consumed_at','consumed_quote_id','committed_minor'])
     is distinct from (to_jsonb(old) - array['revoked_at','consumed_at','consumed_quote_id','committed_minor'])
     or (old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at)
     or (old.consumed_at is not null and new is distinct from old) then
    raise exception 'The reviewed repeat-order approval is immutable.';
  end if;
  return new;
end;
$$;
create trigger private_agent_repeat_approval_guard before update on private_agent_repeat_approvals
  for each row execute function private_agent_keep_repeat_approval();

-- Called by the room immediately after it records and verifies a signed seller
-- quote, in the SAME transaction. A null result leaves the quote with the buyer.
-- The locked grant serializes this decision with revocation and other attempts.
create function private_agent_consider_repeat_quote(room_id uuid, quote_id uuid)
returns text language plpgsql as $$
declare
  approval private_agent_repeat_approvals%rowtype;
  offer jsonb;
  amount integer;
  decision_time timestamptz;
begin
  select * into approval from private_agent_repeat_approvals
    where repeat_job_id = room_id for update;
  if not found or approval.revoked_at is not null or approval.consumed_at is not null then
    return null;
  end if;

  select quote.body into offer
    from private_agent_jobs room
    join dual_workspaces owner on owner.id = room.workspace_id
    join private_agent_jobs source on source.job_id = approval.source_job_id
    join private_agent_job_events quote on quote.job_id = room.job_id and quote.request_id = quote_id
    where room.job_id = room_id and room.status = 'quoted' and room.latest_quote_id = quote_id
      and room.workspace_id = approval.workspace_id and source.workspace_id = approval.workspace_id
      and owner.status = 'active' and owner.wallet_id = approval.owner_wallet_id
      and source.status = 'accepted' and source.latest_quote_id = approval.source_quote_id
      and source.latest_delivery_id = approval.source_delivery_id
      and room.seller_key = approval.seller_key and source.seller_key = approval.seller_key
      and room.brief = approval.approved_brief
      and room.brief->>'sourceJobId' = source.job_id::text
      and room.brief->>'requiredSellerKey' = approval.seller_key
      and quote.actor = 'seller' and quote.kind = 'quote'
      and quote.seller_proof->>'publicKey' = approval.seller_key
      and quote.body->>'currency' = approval.currency
      and quote.body->>'terms' = approval.approved_terms;
  if not found or jsonb_typeof(offer->'amountMinor') is distinct from 'number'
    or (offer->>'amountMinor') !~ '^[0-9]{1,9}$' then
    return null;
  end if;
  amount := (offer->>'amountMinor')::integer;
  decision_time := clock_timestamp();
  if amount > approval.cap_minor or decision_time >= approval.expires_at
    or decision_time >= approval.deadline then
    return null;
  end if;

  update private_agent_repeat_approvals set
    consumed_quote_id = quote_id, committed_minor = amount, consumed_at = decision_time
    where id = approval.id;
  return approval.id::text;
end;
$$;
