-- T-1523 fee authorization record (enabling), ADR-019 decision 5 and owner decision F8: the customer agreement that lets Zuz deduct a platform fee from an account,
-- recorded before any charge exists. Insert-only: nothing here is ever updated or deleted; "live" (latest grant for the holder, no revocation, on the
-- version in force, not a placeholder in prod) is the service's read (T-1524), not a column. The holder is a member enrolment or an institution;
-- org ids carry no cross-schema foreign keys, and vendor ids stay in ops.external_ref. Publishing an agreement version is a back-office action by club_migrator.
create table billing.fee_agreement_version (
  version           int primary key check (version > 0),
  title_en          text not null,
  title_he          text not null,
  body_en           text not null,
  body_he           text not null,
  monthly_fee_minor bigint not null check (monthly_fee_minor >= 0),
  currency          ledger.currency not null,
  hash              text not null check (hash ~ '^[0-9a-f]{64}$'),
  placeholder       boolean not null,
  effective_at      timestamptz not null,
  published_at      timestamptz not null
);
create index fee_agreement_version_effective_idx on billing.fee_agreement_version (effective_at desc);
grant select on billing.fee_agreement_version to club_app;

-- Placeholder version 1, fee 0 (O2: 0 means skip). hash = sha256 hex of 'fee_agreement' \n version \n fee \n currency \n body_en \n body_he.
insert into billing.fee_agreement_version (version, title_en, title_he, body_en, body_he, monthly_fee_minor, currency, hash, placeholder, effective_at, published_at)
select 1, 'Monthly fee authorization (draft)', 'הרשאה לחיוב דמי חודש (טיוטה)', b.en, b.he, 0, 'USD',
  encode(sha256(convert_to('fee_agreement' || E'\n' || 1 || E'\n' || 0 || E'\n' || 'USD' || E'\n' || b.en || E'\n' || b.he, 'UTF8')), 'hex'),
  true, '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z'
from (select
  '[PLACEHOLDER: counsel supplies this wording; it cannot be accepted in production]' as en,
  '[תחליף: הנוסח יסופק על ידי היועץ המשפטי; לא ניתן לאשר אותו בייצור]' as he) b;

create table billing.fee_authorization (
  id                uuid primary key,
  holder_kind       text not null check (holder_kind in ('member_enrolment', 'institution')),
  institution_id    uuid not null,
  enrolment_id      uuid,
  signer_party_id   uuid not null,
  signer_role       text not null check (signer_role in ('member', 'institution_signatory')),
  agreement_version int not null references billing.fee_agreement_version (version),
  agreement_hash    text not null,
  monthly_fee_minor bigint not null check (monthly_fee_minor >= 0),
  currency          ledger.currency not null,
  ip                inet not null,
  device_id         text not null,
  locale            text not null check (locale in ('en', 'he')),
  idempotency_key   text not null check (char_length(idempotency_key) between 8 and 128),
  granted_at        timestamptz not null,
  constraint fee_authorization_holder check (
    (holder_kind = 'member_enrolment' and enrolment_id is not null)
    or (holder_kind = 'institution' and enrolment_id is null)
  ),
  unique (signer_party_id, idempotency_key)
);
create index fee_authorization_enrolment_idx on billing.fee_authorization (enrolment_id, granted_at desc) where enrolment_id is not null;
create index fee_authorization_institution_idx on billing.fee_authorization (institution_id, holder_kind, granted_at desc);
create index fee_authorization_agreement_idx on billing.fee_authorization (agreement_version);
grant select, insert on billing.fee_authorization to club_app;

create table billing.fee_authorization_revocation (
  id                  uuid primary key,
  authorization_id    uuid not null unique references billing.fee_authorization (id),
  revoked_by_party_id uuid not null,
  reason              text not null check (reason in ('member', 'superseded', 'account_closed', 'staff')),
  ip                  inet,
  idempotency_key     text check (idempotency_key is null or char_length(idempotency_key) between 8 and 128),
  revoked_at          timestamptz not null,
  unique (revoked_by_party_id, idempotency_key)
);
grant select, insert on billing.fee_authorization_revocation to club_app;

-- The charge step's attempt record (T-1527), written before the vendor call; the vendor's charge id links afterwards in ops.external_ref.
create table billing.platform_fee_charge (
  id               uuid primary key,
  idempotency_key  text not null unique check (char_length(idempotency_key) between 8 and 128),
  authorization_id uuid not null references billing.fee_authorization (id),
  amount_minor     bigint not null check (amount_minor > 0),
  currency         ledger.currency not null,
  description      text not null check (char_length(description) between 1 and 100),
  attempted_at     timestamptz not null
);
create index platform_fee_charge_authorization_idx on billing.platform_fee_charge (authorization_id);
grant select, insert on billing.platform_fee_charge to club_app;
