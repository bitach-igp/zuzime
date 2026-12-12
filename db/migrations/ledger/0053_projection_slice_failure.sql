-- T-1464 card-authorization sweep: a streak of failed slices becomes a staff case (REQ-CRD-005, REQ-LED-003)
-- The T-1459 sweep reads a card's last 31 days in 7-day slices on a fixed grid; a slice the provider keeps failing (a malformed row is reported like an outage) was only counted. One row records one
-- run's result for one (account, grid_start) slice, and only when it matters: a failure (ok = false), or the first success after a failure (ok = true), which ends the streak. A slice that never fails
-- writes nothing, so growth is bounded by failures, not by reads. The streak is the count of ok = false rows since the latest ok = true row of that (account_id, grid_start); four make a case (ops.case).
-- No vendor id, merchant text or amount is stored: an account id and two instants. insert-only: club_app gets select and insert, never update, delete or truncate. A new table with no rows: the constraints are inline.
create table ops.projection_slice_failure (
  id         uuid primary key,
  account_id uuid not null references ledger.projection_account (id),
  grid_start timestamptz not null,   -- the slice's stable name (sweepSlices, a 7-day grid)
  run_at     timestamptz not null,   -- the sweep run that wrote this row
  ok         boolean not null        -- false: the provider failed the slice; true: it was read after a failure
);
create index projection_slice_failure_streak on ops.projection_slice_failure (account_id, grid_start, run_at desc);

grant select, insert on ops.projection_slice_failure to club_app;
