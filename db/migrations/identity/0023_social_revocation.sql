-- T-2169 an Apple token whose revocation waits for a new try (REQ-AUTH-004, REQ-AUTH-005)
-- One row per removed link or link flow whose revocation has no answer yet, or whose provider call has not returned: the token, sealed
-- app-side with the PII cipher under the associated data of the column it came from (`origin`: `closure` and `link` from
-- identity.federated_token, `flow` from identity.social_flow), keyed by the SHA-256 of the sealed bytes. It is apart from both of
-- those tables, so a new link of the same member and provider is another row elsewhere. The worker takes a row when `next_try_at`
-- is due and counts the try in `tries`; the row is deleted at the first success, at a definite refusal or after the last try.
-- Erasure of an account leaves these rows: each holds a party id and a sealed token and lasts until its last try.
-- A new table, so every constraint is validated on an empty table and nothing needs NOT VALID.
create table identity.social_revocation (
  link_hash            text        primary key,
  party_id             uuid        not null,
  origin               text        not null check (origin in ('closure', 'link', 'flow')),
  refresh_token_sealed bytea       not null,
  tries                integer     not null default 0 check (tries >= 0),
  next_try_at          timestamptz not null
);
create index on identity.social_revocation (next_try_at);

grant select, insert, delete on identity.social_revocation to club_app;
grant update (tries, next_try_at) on identity.social_revocation to club_app;
