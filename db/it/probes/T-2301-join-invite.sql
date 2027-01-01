-- Source: specs/tasks/T-2301.md. Migration org/0018: org.join_request can end as `invited`, from `submitted` only; org.invite has the
-- channel `link`, the only one with no recipient_hash.
-- case: join_request: invited comes from submitted only, decided by a person, with no personal data, and never changes
-- role: superuser
-- expect: ok 1
insert into org.institution (id, name, market) values ('00000000-0000-7000-8000-000000230101', 'Probe Seminary', 'IL');
-- expect: ok 1
insert into org.member (id, institution_id, member_name) values ('00000000-0000-7000-8000-000000230102', '00000000-0000-7000-8000-000000230101', 'Probe Student');
-- role: club_app
-- expect: ok 1
insert into org.join_request (id, institution_id, member_id, created_by, idempotency_key, token_hash, link_expires_at, created_at) values ('00000000-0000-7000-8000-000000230103', '00000000-0000-7000-8000-000000230101', '00000000-0000-7000-8000-000000230102', '00000000-0000-7000-8000-0000002301a0', 't2301-probe', decode(repeat('a3', 32), 'hex'), now() + interval '7 days', now());
-- expect: error 23514 message=cannot go from open to invited
update org.join_request set status = 'invited', submitted_at = now(), decided_at = now(), decided_by = created_by where id = '00000000-0000-7000-8000-000000230103';
-- expect: ok 1
update org.join_request set status = 'submitted', submitted_at = now(), phone = '\x01', first_name = '\x01', last_name = '\x01', email = '\x01', date_of_birth = '\x01', category = '\x01', notice_version = 'v1' where id = '00000000-0000-7000-8000-000000230103';
-- expect: error 23514 constraint=join_request_personal_data
update org.join_request set status = 'invited', decided_at = now(), decided_by = created_by where id = '00000000-0000-7000-8000-000000230103';
-- expect: error 23514 constraint=join_request_times
update org.join_request set status = 'invited', decided_at = now(), phone = null, first_name = null, last_name = null, email = null, date_of_birth = null, category = null, notice_version = null where id = '00000000-0000-7000-8000-000000230103';
-- expect: error 23514 constraint=join_request_times
update org.join_request set status = 'invited', decided_by = created_by, phone = null, first_name = null, last_name = null, email = null, date_of_birth = null, category = null, notice_version = null where id = '00000000-0000-7000-8000-000000230103';
-- expect: ok 1
update org.join_request set status = 'invited', decided_at = now(), decided_by = created_by, phone = null, first_name = null, last_name = null, email = null, date_of_birth = null, category = null, notice_version = null where id = '00000000-0000-7000-8000-000000230103';
-- expect: error 23514 message=an ended request never changes
update org.join_request set status = 'approved' where id = '00000000-0000-7000-8000-000000230103';
-- expect: error 23514 constraint=invite_recipient_hash_check
insert into org.invite (id, idempotency_key, member_id, channel, recipient_hash, token_hash, sent_at, expires_at) values ('00000000-0000-7000-8000-000000230104', 't2301-probe-1', '00000000-0000-7000-8000-000000230102', 'link', 'x', 't2301-hash-1', now(), now() + interval '30 days');
-- expect: error 23514 constraint=invite_recipient_hash_check
insert into org.invite (id, idempotency_key, member_id, channel, token_hash, sent_at, expires_at) values ('00000000-0000-7000-8000-000000230104', 't2301-probe-1', '00000000-0000-7000-8000-000000230102', 'email', 't2301-hash-1', now(), now() + interval '30 days');
-- expect: error 23514 constraint=invite_recipient_hash_check
insert into org.invite (id, idempotency_key, member_id, channel, token_hash, sent_at, expires_at) values ('00000000-0000-7000-8000-000000230104', 't2301-probe-1', '00000000-0000-7000-8000-000000230102', 'sms', 't2301-hash-1', now(), now() + interval '30 days');
-- expect: error 23514 constraint=invite_channel_check
insert into org.invite (id, idempotency_key, member_id, channel, recipient_hash, token_hash, sent_at, expires_at) values ('00000000-0000-7000-8000-000000230104', 't2301-probe-1', '00000000-0000-7000-8000-000000230102', 'post', 'x', 't2301-hash-1', now(), now() + interval '30 days');
-- expect: ok 1
insert into org.invite (id, idempotency_key, member_id, channel, token_hash, sent_at, expires_at) values ('00000000-0000-7000-8000-000000230104', 't2301-probe-1', '00000000-0000-7000-8000-000000230102', 'link', 't2301-hash-1', now(), now() + interval '30 days');
