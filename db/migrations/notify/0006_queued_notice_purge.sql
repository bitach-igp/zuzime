-- T-2175 a finished notice is kept for 90 days, then deleted (REQ-NOT-001)
-- club_app gets delete on notify.queued_notice. Postgres has no row-level grant, so a BEFORE DELETE row trigger refuses a queued row, for every
-- role including the owner: a queued notice is never deleted. Which finished rows are old enough is the purge's rule (`NoticeGate.purge`).
-- The message names no id, member or value. No update or truncate grant changes. Forward-only.

create function notify.queued_notice_delete_guard() returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
begin
  if old.state = 'queued' then
    raise exception 'notify.queued_notice: a queued notice is never deleted';
  end if;
  return old;
end $$;
create trigger queued_notice_delete_guard before delete on notify.queued_notice for each row execute function notify.queued_notice_delete_guard();
grant delete on notify.queued_notice to club_app;

-- The purge reads the finished rows by when they ended. The table is small, so the index is built in the file's transaction.
-- squawk-ignore require-concurrent-index-creation
create index queued_notice_done_idx on notify.queued_notice (done_at) where state <> 'queued';
