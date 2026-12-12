-- T-1465 the card-authorization sweep runs once per 6-hour bucket across the club (REQ-CRD-005)
-- One row per cycle job and bucket, written when a run did its work: a worker that finds the row for the current bucket skips the run, whichever market it serves. bucket_start is the
-- start of a fixed UTC 6-hour grid (floor(epoch / 6h) * 6h), so two workers agree on it. ops.job_run keys a nightly job by Israel day and cannot hold four runs a day. Insert-only for the service
-- role: a recorded run is never edited or forgotten (club_app gets select and insert, never update, delete or truncate). A new table with no rows: the constraints are inline.
create table ops.job_cycle (
  job          text not null,
  bucket_start timestamptz not null,   -- the start of the fixed UTC 6-hour bucket the run belongs to
  run_at       timestamptz not null,   -- when the run finished
  primary key (job, bucket_start)
);

grant select, insert on ops.job_cycle to club_app;
