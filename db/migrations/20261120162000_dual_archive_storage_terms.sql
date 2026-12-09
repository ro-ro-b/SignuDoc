-- Require confirmation evidence before journalling a new archive renewal.
-- A previous build cannot dispatch an unconfirmed renewal during rollout.
create or replace function require_archive_storage_confirmations()
returns trigger language plpgsql as $$
begin
  if coalesce((new.state #>> '{pending,snapshot,revision}')::integer, 0) > 1
     and (new.state #> '{pending,snapshot}') is distinct from (old.state #> '{pending,snapshot}')
     and (case jsonb_typeof(new.state #> '{pending,storageConfirmations}')
         when 'array' then jsonb_array_length(new.state #> '{pending,storageConfirmations}') < 2
         else true
         end) then
    raise exception using errcode = '23514', message = 'Archive renewal requires storage confirmations.';
  end if;
  return new;
end;
$$;

create trigger dual_archive_storage_confirmation_gate
before update of state on dual_agreement_archives
for each row execute function require_archive_storage_confirmations();
