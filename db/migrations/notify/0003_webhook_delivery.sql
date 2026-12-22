-- T-1823 webhook endpoints, messages, deliveries and attempts of the in-house events adapter (REQ-NOT-002)
create type notify.webhook_status as enum ('pending', 'succeeded', 'failed', 'exhausted');
create type notify.webhook_row as enum ('claim', 'outcome');

create table notify.webhook_endpoint (
  endpoint_id     text primary key,                   -- the port's id
  institution_id  text not null,
  url             text not null,
  event_types     text[] not null,
  active          boolean not null default true
);
create index on notify.webhook_endpoint (institution_id) where active;
comment on column notify.webhook_endpoint.endpoint_id is 'Signing secrets are never stored in notify.webhook_* tables: the secret store keeps them under this id.';

create table notify.webhook_message (
  message_id      text primary key,
  key             text not null unique,
  institution_id  text not null,
  event_type      text not null,
  body            text not null,                      -- the signed bytes, ids only
  created_at      timestamptz not null
);

create table notify.webhook_delivery (
  message_id       text not null references notify.webhook_message,
  endpoint_id      text not null references notify.webhook_endpoint,
  status           notify.webhook_status not null,
  position         int not null,                      -- place on the retry ladder, written by the claim
  next_attempt_at  timestamptz,                       -- null once ended
  give_up_at       timestamptz,
  primary key (message_id, endpoint_id)
);
create index on notify.webhook_delivery (endpoint_id);
create index on notify.webhook_delivery (next_attempt_at) where next_attempt_at is not null;

-- Insert-only: a claim writes a row and its outcome writes another under the same number; a replay writes an outcome row.
-- No reference to the delivery: an endpoint made after the message can be replayed to and has none.
create table notify.webhook_attempt (
  id               bigint generated always as identity primary key,
  message_id       text not null references notify.webhook_message,
  endpoint_id      text not null references notify.webhook_endpoint,
  attempt_number   int not null,
  kind             notify.webhook_row not null,
  position         int,                               -- claim rows only
  attempt_id       text not null,
  status           notify.webhook_status not null,
  response_status  int,
  at               timestamptz not null,
  next_retry_at    timestamptz,
  replay_key       text unique,
  unique (message_id, endpoint_id, attempt_number, kind)
);
create index on notify.webhook_attempt (endpoint_id);

grant select, insert, update on notify.webhook_endpoint, notify.webhook_delivery to club_app;
grant select, insert on notify.webhook_message, notify.webhook_attempt to club_app;
