-- T-1730 the record of a member's per-diem send (REQ-PAY-001, REQ-PAY-005)
-- One row per accepted send: what the member asked for. The bank legs stay in ops.transfer, which stays the only record of money. id is the public
-- send id; workflow_id is the id the move runs under, so it is the prefix of the leg keys and no answer carries it. The member's key is scoped to the
-- member. The recipient context is on the row because a held send has no transfer yet; the two bytea columns are sealed by the caller.
-- What the member asked for cannot be changed: club_app gets select, insert and update on the state columns only, never delete or truncate.
-- The release time is set at the insert and never changed. The allowed moves are enforced here too (the guard below), not only in the store:
-- an ended send that could be reopened could send money.
-- A new table with no rows: the constraints and the indexes are inline.
create table ops.per_diem_send (
  id                     uuid primary key,
  workflow_id            uuid not null unique,
  from_party_id          uuid not null,
  idempotency_key        text not null,
  sender_enrolment_id    uuid not null,
  recipient_enrolment_id uuid not null,
  to_party_id            uuid not null,
  amount_minor           bigint not null check (amount_minor > 0),
  currency               text not null check (currency = 'USD'),
  note                   text check (char_length(note) <= 140),
  market                 text not null check (market in ('IL', 'US')),
  state                  text not null check (state in ('held', 'started', 'settled', 'returned', 'failed', 'cancelled')),
  hold_releases_at       timestamptz,
  failure_code           text,
  category               text,
  israel_connection      bytea check (israel_connection is null or octet_length(israel_connection) > 0),
  recipient_name         bytea check (recipient_name is null or octet_length(recipient_name) > 0),
  qualification_basis    text,
  organization_id        text,
  created_at             timestamptz not null,
  updated_at             timestamptz not null,
  ended_at               timestamptz,
  unique (from_party_id, idempotency_key),
  check (id <> workflow_id),
  check (sender_enrolment_id <> recipient_enrolment_id),
  check (from_party_id <> to_party_id),
  check (state <> 'held' or hold_releases_at is not null),
  check ((ended_at is not null) = (state in ('settled', 'returned', 'failed', 'cancelled')))
);

create index per_diem_send_from_idx on ops.per_diem_send (from_party_id, created_at desc);
create index per_diem_send_to_idx on ops.per_diem_send (to_party_id, created_at desc);
create index per_diem_send_open_idx on ops.per_diem_send (market, created_at, id) where state in ('held', 'started');
create index per_diem_send_ended_idx on ops.per_diem_send (market, ended_at, id) where state in ('returned', 'failed', 'cancelled');

-- held may become started, cancelled or failed; started may become settled, returned or failed. A send that has ended never changes again.
-- An update that keeps a live send's state is not a move and passes.
create function ops.per_diem_send_guard() returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
begin
  if old.state in ('settled', 'returned', 'failed', 'cancelled') then
    raise exception 'a per-diem send that is % has ended and never changes', old.state using errcode = '23514';
  end if;
  if new.state <> old.state and not (
    (old.state = 'held' and new.state in ('started', 'cancelled', 'failed'))
    or (old.state = 'started' and new.state in ('settled', 'returned', 'failed'))
  ) then
    raise exception 'a per-diem send cannot go from % to %', old.state, new.state using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger per_diem_send_guard before update on ops.per_diem_send for each row execute function ops.per_diem_send_guard();

grant select, insert on ops.per_diem_send to club_app;
grant update (state, failure_code, updated_at, ended_at) on ops.per_diem_send to club_app;
