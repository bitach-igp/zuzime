-- T-2301 an invite made from a join request (REQ-INS-031, REQ-INS-002): a person who has an account already takes the place with it.
-- org.join_request gets the ended status `invited`, from `submitted` only, decided by a staff member. join_request_personal_data (0016)
-- already asks every ended status to hold no personal value.
-- org.invite gets the channel `link`: staff send the link themselves, so there is no address, and recipient_hash is null for it alone.
-- Each dropped check is added again as a superset in the same transaction; NOT VALID skips only the scan of rows that satisfy it already.
-- squawk-ignore ban-drop-constraint
alter table org.join_request drop constraint join_request_status_check;
alter table org.join_request add constraint join_request_status_check check (status in ('open','submitted','approved','refused','expired','invited')) not valid;
-- squawk-ignore ban-drop-constraint
alter table org.join_request drop constraint join_request_times;
alter table org.join_request add constraint join_request_times check (
  (status <> 'open' or submitted_at is null)
  and (status not in ('submitted','approved','invited') or submitted_at is not null)
  and (decided_at is not null) = (status in ('approved','refused','expired','invited'))
  and (decided_by is not null) = (status in ('approved','refused','invited'))) not valid;

create or replace function org.join_request_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'open' then
      raise exception 'join_request % must start open', new.id using errcode = '23514';
    end if;
    return new;
  end if;
  if old.status not in ('open', 'submitted') then
    raise exception 'join_request % is %, and an ended request never changes', old.id, old.status using errcode = '23514';
  end if;
  if new.status <> old.status
     and not (old.status = 'open' and new.status in ('submitted', 'refused', 'expired'))
     and not (old.status = 'submitted' and new.status in ('approved', 'refused', 'expired', 'invited')) then
    raise exception 'join_request % cannot go from % to %', old.id, old.status, new.status using errcode = '23514';
  end if;
  return new;
end $$;

-- squawk-ignore ban-drop-constraint
alter table org.invite drop constraint invite_channel_check;
alter table org.invite add constraint invite_channel_check check (channel in ('email','sms','link')) not valid;
alter table org.invite add constraint invite_recipient_hash_check check ((recipient_hash is null) = (channel = 'link')) not valid;
-- The one reader, the admin customer search, compares it for equality, which a null never meets; the check above keeps it for email and sms.
-- squawk-ignore ban-drop-not-null
alter table org.invite alter column recipient_hash drop not null;
