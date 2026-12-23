-- T-1851 the stored queue of member notices that wait for the end of quiet hours (REQ-NOT-001)
-- A row names the member, never an address: the gate finds the phone, the language and the amount's text when it sends.
-- Erasure of a member: identity.erase_closed_party leaves this table as it is, like notify.preference. The erasure removes the phone, and
-- the gate drops a notice of a member with no phone at its next release, which clears `data` and the amount. What stays is the ids, the
-- template and the times: the key is what keeps a repeated call from sending again.
create type notify.notice_state as enum ('queued', 'sent', 'dropped');

create table notify.queued_notice (
  id               uuid primary key,
  party_id         uuid not null,                     -- a member; ids only across schemas, as in notify.preference
  channel          text not null check (channel in ('sms', 'email', 'whatsapp')),            -- a push never waits
  template         text not null check (length(template) <= 80),
  category         text not null check (category in ('money', 'service', 'marketing')),      -- never 'security' or 'emergency'
  data             jsonb not null check (jsonb_typeof(data) = 'object' and octet_length(data::text) <= 4096),
  amount_minor     bigint check (amount_minor >= 0),
  currency         ledger.currency,
  idempotency_key  text not null unique check (length(idempotency_key) <= 300),
  release_at       timestamptz not null,              -- when it is due; a claim moves it forward before the send
  give_up_at       timestamptz not null,              -- 48 hours after its first release time
  state            notify.notice_state not null default 'queued',
  attempts         int not null default 0,            -- written by the claim
  created_at       timestamptz not null,
  done_at          timestamptz,
  check ((amount_minor is null) = (currency is null)),
  check ((state = 'queued') = (done_at is null)),
  check (state = 'queued' or (data = '{}' and amount_minor is null))
);
create index on notify.queued_notice (release_at) where state = 'queued';

grant select, insert, update on notify.queued_notice to club_app;
