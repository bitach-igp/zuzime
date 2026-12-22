-- T-1914 the store of an Apple or Google sign-in (REQ-AUTH-004, REQ-AUTH-013)
-- identity.social_flow holds one row per started browser flow. The state and the exchange code are kept as base64url SHA-256, the
-- app's verifier only as the S256 challenge it sent, and an Apple link's refresh token sealed app-side with the PII cipher (the column
-- name as associated data). No email, name or address. A state and a code are each taken once, by one statement that checks the
-- expiry; a flow is deleted when its code is taken or it is dropped, and each new flow deletes those more than an hour past their
-- expiry. After 5 wrong verifiers the code is dead.
-- identity.end_social_link is the only way club_app removes a link row of ops.external_ref: that table gets no DELETE grant. It deletes
-- the link of one party (entity type `member`, provider `apple` or `google`) and its stored token, and says whether it did. With
-- match_token it does so only while the stored token is still expected_token (null: no token stored). SECURITY DEFINER, owned by the
-- migrating role (which owns the tables), with a pinned search_path and every table schema-qualified; EXECUTE goes to club_app only.
-- A new table, so every constraint is validated on an empty table and nothing needs NOT VALID.
create type identity.social_flow_mode as enum ('sign_in', 'link');
create type identity.social_provider as enum ('apple', 'google');

create table identity.social_flow (
  id                   uuid                      primary key,
  state_hash           text                      not null unique,
  code_hash            text                      unique,
  mode                 identity.social_flow_mode not null,
  provider             identity.social_provider  not null,
  device_id            text                      not null,
  challenge            text                      not null,
  nonce                text                      not null,
  party_id             uuid,
  session_id           uuid,
  expires_at           timestamptz               not null,
  state_taken_at       timestamptz,
  code_expires_at      timestamptz,
  wrong_verifiers      integer                   not null default 0 check (wrong_verifiers between 0 and 5),
  subject              text,
  refresh_token_sealed bytea,
  check ((mode = 'link') = (party_id is not null)),
  check ((mode = 'link') = (session_id is not null)),
  check ((code_hash is null) = (code_expires_at is null)),
  check ((code_hash is null) = (subject is null)),
  check (refresh_token_sealed is null or (mode = 'link' and provider = 'apple'))
);
create index on identity.social_flow (expires_at);

grant select, insert, delete on identity.social_flow to club_app;
grant update (state_taken_at, code_hash, code_expires_at, wrong_verifiers, subject, refresh_token_sealed) on identity.social_flow to club_app;

create function identity.end_social_link(party uuid, link_provider text, expected_token bytea default null, match_token boolean default false)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  if link_provider is null or link_provider not in ('apple', 'google') then
    raise exception 'end_social_link: provider must be apple or google' using errcode = 'P0001';
  end if;
  -- The link row is locked first, so two ends of one link run one after the other.
  perform 1 from ops.external_ref r where r.entity_type = 'member' and r.entity_id = party and r.provider = link_provider for update;
  if not found then
    return false;
  end if;
  if match_token and (select t.refresh_token_sealed from identity.federated_token t where t.party_id = party and t.provider = link_provider) is distinct from expected_token then
    return false;
  end if;
  delete from identity.federated_token t where t.party_id = party and t.provider = link_provider;
  delete from ops.external_ref r where r.entity_type = 'member' and r.entity_id = party and r.provider = link_provider;
  return true;
end;
$$;

revoke all on function identity.end_social_link(uuid, text, bytea, boolean) from public;
grant execute on function identity.end_social_link(uuid, text, bytea, boolean) to club_app;
