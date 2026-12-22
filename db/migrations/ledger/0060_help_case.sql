-- T-1857 help cases (REQ-MKT-001): whose a partner case is, known without asking the partner. No message text is stored here or anywhere else;
-- the partner's case id lives only in ops.external_ref (entity_type 'help_case'). request_hash is a keyed hash (the PII index key, its own purpose label) of the member, the kind and the message as sent (card numbers masked).
-- ops.* is not insert-only: club_app gets select, insert and update (no delete). A new table with no rows: the constraints are inline.
create table ops.help_case (
  id uuid primary key,
  member_party_id uuid not null,
  market text not null check (market in ('IL', 'US')),
  kind text not null check (kind in ('help', 'lost_card', 'travel')),
  provider text not null,
  state text not null check (state in ('opening', 'open', 'in_progress', 'resolved', 'closed')),
  idempotency_key text not null,
  request_hash text not null,
  opened_at timestamptz not null,
  updated_at timestamptz not null,
  unique (member_party_id, idempotency_key)
);
create index help_case_member_opened on ops.help_case (member_party_id, opened_at);
grant select, insert, update on ops.help_case to club_app;
