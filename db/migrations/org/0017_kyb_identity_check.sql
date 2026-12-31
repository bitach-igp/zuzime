-- T-2311 the bank's identity check of an institution's control person (REQ-INS-011): the partner bank makes the check outside
-- this system, and compliance records that it passed. A row holds the bank's reference, when there is one, and a note saying where
-- the evidence is; never a document, an image or a document number. Insert-only.
-- `after_decision` is the institution's last KYB decision when the row was written: the next decision a person makes ends the row's use.
create table org.kyb_identity_check (
  id               uuid primary key,
  seq              bigint generated always as identity unique,
  person_id        uuid not null references org.kyb_person(id),
  idempotency_key  text not null unique,
  reference        text check (length(reference) between 1 and 200),
  note             text not null check (length(note) between 1 and 500),
  after_decision   bigint references org.kyb_decision(seq),
  recorded_by      uuid not null,
  recorded_at      timestamptz not null
);
create index on org.kyb_identity_check (person_id, seq desc);

grant select, insert on org.kyb_identity_check to club_app;
