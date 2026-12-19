-- T-1692 the SMS one-time-code leg of the auth port (REQ-AUTH-001)
-- One row per code sent: the phone sealed (T-0024), a 32-byte keyed hash of the code under the challenge id (never the code), its
-- expiry, the attempts left and when it was closed (verified, exhausted, expired, or its SMS failed). `otp_id` is the unguessable
-- handle the member's app sends back, not a row id. Rows are swept a day after they expire, by the insert of a newer one.
-- New table, so every constraint is validated on an empty table and nothing needs NOT VALID.
create table identity.otp_challenge (
  otp_id        text        primary key,
  phone_sealed  bytea       not null,
  code_hash     bytea       not null check (octet_length(code_hash) = 32),
  expires_at    timestamptz not null,
  attempts_left integer     not null check (attempts_left >= 0),
  created_at    timestamptz not null,
  closed_at     timestamptz
);
create index on identity.otp_challenge (expires_at);

grant select, insert, update, delete on identity.otp_challenge to club_app;
