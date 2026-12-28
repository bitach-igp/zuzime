-- T-2097 when the provider was asked to send an email of the queue (REQ-NOT-001)
-- `NoticeGate` writes it right before the request, and clears it when the provider answers that it did not take the mail. A claim that finds it
-- set ends the notice with no request, so an email is not sent twice. Null for every other channel, and for every earlier row. The grants of the
-- table cover the column.
alter table notify.queued_notice add column asked_at timestamptz;
