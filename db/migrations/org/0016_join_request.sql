-- T-2074 join requests (REQ-INS-031): one beneficiary staff added by name, the single-use link they were given and what they then sent.
-- The link's token and the page session are kept only as their SHA-256. The phone, names, email, date of birth and category are sealed by
-- the PII cipher, each under its own column's name (org.join_request.<column>). They are here only until the request ends: an ended row
-- holds none of them. The row stays, so the institution's list can say how a request ended.
-- States: open -> submitted, refused or expired; submitted -> approved, refused or expired. An ended row never changes.
create table org.join_request (
  id                  uuid primary key,
  institution_id      uuid not null references org.institution(id),
  member_id           uuid not null references org.member(id),
  created_by          uuid not null,
  idempotency_key     text not null,
  token_hash          bytea not null check (octet_length(token_hash) = 32),
  status              text not null default 'open' check (status in ('open','submitted','approved','refused','expired')),
  link_expires_at     timestamptz not null,
  code_starts         int not null default 0 check (code_starts between 0 and 5),
  session_hash        bytea check (octet_length(session_hash) = 32),
  session_expires_at  timestamptz,
  phone               bytea,                        -- sealed; the number confirmed by a one-time code
  first_name          bytea,                        -- sealed
  last_name           bytea,                        -- sealed
  email               bytea,                        -- sealed
  date_of_birth       bytea,                        -- sealed
  category            bytea,                        -- sealed; the store checks it against the closed list first
  notice_version      text,                         -- the notice the page showed before the submission
  created_at          timestamptz not null,
  submitted_at        timestamptz,
  decided_at          timestamptz,                  -- when the request ended, by a decision or by time
  decided_by          uuid,                         -- the staff member; null when time ended it
  unique (institution_id, idempotency_key),
  unique (token_hash),
  -- `else` is every ended status. While `open`, a phone never stands without the session whose end clears it.
  constraint join_request_personal_data check (case status
    when 'open' then num_nonnulls(first_name, last_name, email, date_of_birth, category, notice_version) = 0
      and num_nonnulls(phone, session_hash, session_expires_at) in (0, 3)
    when 'submitted' then num_nonnulls(phone, first_name, last_name, email, date_of_birth, category, notice_version) = 7
      and num_nonnulls(session_hash, session_expires_at) = 0
    else num_nonnulls(phone, first_name, last_name, email, date_of_birth, category, notice_version, session_hash, session_expires_at) = 0
  end),
  constraint join_request_times check (
    (status <> 'open' or submitted_at is null)
    and (status not in ('submitted','approved') or submitted_at is not null)
    and (decided_at is not null) = (status in ('approved','refused','expired'))
    and (decided_by is not null) = (status in ('approved','refused')))
);
create unique index join_request_one_live on org.join_request (member_id) where status in ('open','submitted');
create index on org.join_request (member_id);
create index on org.join_request (institution_id, created_at desc);
-- The expiry sweep's three reads.
create index join_request_link_due on org.join_request (link_expires_at) where status = 'open';
create index join_request_decision_due on org.join_request (submitted_at) where status = 'submitted';
create index join_request_session_due on org.join_request (session_expires_at) where session_expires_at is not null;

create function org.join_request_guard() returns trigger language plpgsql as $$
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
     and not (old.status = 'submitted' and new.status in ('approved', 'refused', 'expired')) then
    raise exception 'join_request % cannot go from % to %', old.id, old.status, new.status using errcode = '23514';
  end if;
  return new;
end $$;
create trigger join_request_guard before insert or update on org.join_request for each row execute function org.join_request_guard();
revoke execute on function org.join_request_guard() from public;

-- No delete, and no update of who the request is for, who made it, or its key.
grant select, insert on org.join_request to club_app;
grant update (token_hash, status, link_expires_at, code_starts, session_hash, session_expires_at, phone, first_name, last_name, email,
  date_of_birth, category, notice_version, submitted_at, decided_at, decided_by) on org.join_request to club_app;
