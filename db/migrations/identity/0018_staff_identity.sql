-- T-1505 staff identity schema (REQ-AUTH-009, REQ-ADM-001): the ZuZ staff (the people who run the admin console) get their own
-- identity tables, apart from members and apart from institution staff (ADR-020 sections 1, 3, 5, 6). An account is invited,
-- active, suspended or removed; a role grant is one row per (staff, role) while live; a passkey and a session are revoked with a
-- reason, never deleted; an invite is stored only as a hash and a founding invite is the one kind with no approval.
-- New tables, so every constraint is validated on an empty table and nothing needs NOT VALID. club_app gets select, insert and
-- update only (no DELETE anywhere here), club_jit nothing, and club_readonly nothing (no identity table is granted to it).
create table identity.staff_account (
  id                uuid primary key,
  display_name      text not null check (char_length(display_name) between 1 and 120),
  email_sealed      bytea not null,
  email_index       bytea not null,
  status            text not null check (status in ('invited','active','suspended','removed')),
  created_via       text not null check (created_via in ('founding','invite')),
  failed_assertions integer not null default 0 check (failed_assertions >= 0),
  created_at        timestamptz not null,
  status_changed_at timestamptz not null
);
-- A removed person can be invited again as a new account.
create unique index staff_account_email_live on identity.staff_account (email_index) where status <> 'removed';

create table identity.staff_role (
  id          uuid primary key,
  staff_id    uuid not null references identity.staff_account (id),
  role        text not null check (role in ('admin','compliance','finance','ops','support')),
  granted_at  timestamptz not null,
  approval_id uuid,                                     -- null only for a founding admin's admin grant
  revoked_at  timestamptz,
  revoked_by  uuid
);
create unique index staff_role_live on identity.staff_role (staff_id, role) where revoked_at is null;
create index on identity.staff_role (staff_id);

create table identity.staff_passkey (
  credential_id  text primary key,
  staff_id       uuid not null references identity.staff_account (id),
  public_key     bytea not null,
  counter        bigint not null check (counter >= 0),
  nickname       text check (char_length(nickname) <= 60),
  created_at     timestamptz not null,
  last_used_at   timestamptz,
  revoked_at     timestamptz,
  revoked_reason text check (revoked_reason in ('self','reenrolment','removed')),
  check ((revoked_at is null) = (revoked_reason is null))
);
create index on identity.staff_passkey (staff_id);

create table identity.staff_session (
  id             uuid primary key,
  staff_id       uuid not null references identity.staff_account (id),
  secret_hash    text not null unique,
  created_at     timestamptz not null,
  last_seen_at   timestamptz not null,
  expires_at     timestamptz not null,
  revoked_at     timestamptz,
  revoked_reason text check (revoked_reason in ('sign_out','suspended','removed','reenrolment')),
  check ((revoked_at is null) = (revoked_reason is null))
);
create index on identity.staff_session (staff_id) where revoked_at is null;

create table identity.staff_invite (
  id           uuid primary key,
  staff_id     uuid not null references identity.staff_account (id),
  kind         text not null check (kind in ('founding','invite','reenrolment')),
  code_hash    text not null unique,
  approval_id  uuid,
  issued_at    timestamptz not null,
  expires_at   timestamptz not null check (expires_at > issued_at),
  consumed_at  timestamptz,
  revoked_at   timestamptz,
  announced_at timestamptz,                             -- set by the worker once a founding invite is alerted
  check ((kind = 'founding') = (approval_id is null))
);
create index on identity.staff_invite (staff_id);
create index on identity.staff_invite (issued_at) where kind = 'founding' and announced_at is null;

grant select, insert, update on identity.staff_account, identity.staff_role, identity.staff_passkey, identity.staff_session, identity.staff_invite to club_app;

-- Separate kinds keep a member caller (who picks the deviceId key of a member sign-in) from replacing or taking a staff ceremony.
-- The drop is re-added as a superset by the next statement in the same transaction; pre-launch, no live rows.
-- squawk-ignore ban-drop-constraint
alter table identity.passkey_ceremony drop constraint passkey_ceremony_kind_check;
alter table identity.passkey_ceremony add constraint passkey_ceremony_kind_check check (kind in ('registration','authentication','step_up','staff_registration','staff_authentication','staff_step_up')) not valid;
