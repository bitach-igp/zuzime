-- T-1700 a refused start takes its own row back (REQ-AUTH-001)
-- `identity.otp_start` counts the starts of a phone in a window (three in ten minutes). A start that is refused must not be counted, so the
-- service role may delete from the table; the delete is by the row's own id. Nothing else changes: the columns, the index and the
-- select and insert grants stay as in 0003, and the rows still hold the phone's blind index only.
grant delete on identity.otp_start to club_app;
