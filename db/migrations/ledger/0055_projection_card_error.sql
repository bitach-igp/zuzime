-- T-1468 card-authorization sweep: a card that keeps erroring outright becomes a staff case (REQ-CRD-005, REQ-LED-003)
-- T-1464 records a slice the provider fails; a card whose sweep THROWS (a database error or an unexpected Error on its rows) is left out of that and was only counted in the run's answer. One row records
-- one run's result for one account, and only when it matters: an error (ok = false, with its class), or the first success after an error (ok = true), which ends the streak. A card that never errors writes
-- nothing, so growth is bounded by errors, not by reads. The streak is the count of ok = false rows since the latest ok = true row of that account; four make a case (ops.case). FEATURE_OFF is never recorded.
-- error_class is a class name only (a DomainError code, or Error or unknown), never a message: at most 64 characters, null on a success row. No vendor id, card ref or amount is stored: an account id and an instant.
-- insert-only: club_app gets select and insert, never update, delete or truncate. A new table with no rows: the constraints are inline.
create table ops.projection_card_error (
  id          uuid primary key,
  account_id  uuid not null references ledger.projection_account (id),
  run_at      timestamptz not null,   -- the sweep run that wrote this row
  ok          boolean not null,       -- false: the card's sweep threw; true: it finished after an error
  error_class text null check (char_length(error_class) <= 64)
);
create index projection_card_error_streak on ops.projection_card_error (account_id, run_at desc);

grant select, insert on ops.projection_card_error to club_app;
