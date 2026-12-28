-- Source: specs/tasks/T-2074.md. Migration org/0016: org.join_request (no delete, column-level update grant, one live request per member, the
-- one-way status trigger, and the personal columns present only until the request ends).
-- case: join_request: club_app cannot delete, an ended row cannot be changed, and it holds no personal data
-- role: superuser
-- expect: ok 1
insert into org.institution (id, name, market) values ('00000000-0000-7000-8000-000000207401', 'Probe Seminary', 'IL');
-- expect: ok 1
insert into org.member (id, institution_id, member_name) values ('00000000-0000-7000-8000-000000207402', '00000000-0000-7000-8000-000000207401', 'Probe Student');
-- role: club_app
-- expect: error 23514 message=must start open
insert into org.join_request (id, institution_id, member_id, created_by, idempotency_key, token_hash, status, link_expires_at, created_at) values ('00000000-0000-7000-8000-000000207403', '00000000-0000-7000-8000-000000207401', '00000000-0000-7000-8000-000000207402', '00000000-0000-7000-8000-0000002074a0', 't2074-probe', decode(repeat('ab', 32), 'hex'), 'approved', now() + interval '7 days', now());
-- expect: ok 1
insert into org.join_request (id, institution_id, member_id, created_by, idempotency_key, token_hash, link_expires_at, created_at) values ('00000000-0000-7000-8000-000000207403', '00000000-0000-7000-8000-000000207401', '00000000-0000-7000-8000-000000207402', '00000000-0000-7000-8000-0000002074a0', 't2074-probe', decode(repeat('ab', 32), 'hex'), now() + interval '7 days', now());
-- expect: error 23505 constraint=join_request_one_live
insert into org.join_request (id, institution_id, member_id, created_by, idempotency_key, token_hash, link_expires_at, created_at) values ('00000000-0000-7000-8000-000000207404', '00000000-0000-7000-8000-000000207401', '00000000-0000-7000-8000-000000207402', '00000000-0000-7000-8000-0000002074a0', 't2074-probe-2', decode(repeat('ac', 32), 'hex'), now() + interval '7 days', now());
-- expect: error 42501
delete from org.join_request where id = '00000000-0000-7000-8000-000000207403';
-- expect: error 42501
update org.join_request set member_id = member_id where id = '00000000-0000-7000-8000-000000207403';
-- expect: error 23514 message=cannot go from open to approved
update org.join_request set status = 'approved', submitted_at = now(), decided_at = now(), decided_by = created_by where id = '00000000-0000-7000-8000-000000207403';
-- expect: error 23514 constraint=join_request_personal_data
update org.join_request set status = 'submitted', submitted_at = now() where id = '00000000-0000-7000-8000-000000207403';
-- expect: ok 1
update org.join_request set status = 'submitted', submitted_at = now(), phone = '\x01', first_name = '\x01', last_name = '\x01', email = '\x01', date_of_birth = '\x01', category = 'other', notice_version = 'v1' where id = '00000000-0000-7000-8000-000000207403';
-- expect: error 23514 constraint=join_request_personal_data
update org.join_request set status = 'refused', decided_at = now(), decided_by = created_by where id = '00000000-0000-7000-8000-000000207403';
-- expect: ok 1
update org.join_request set status = 'refused', decided_at = now(), decided_by = created_by, phone = null, first_name = null, last_name = null, email = null, date_of_birth = null, category = null, notice_version = null where id = '00000000-0000-7000-8000-000000207403';
-- expect: error 23514 message=an ended request never changes
update org.join_request set code_starts = 1 where id = '00000000-0000-7000-8000-000000207403';
-- expect: error 23514 message=an ended request never changes
update org.join_request set status = 'open', decided_at = null, decided_by = null where id = '00000000-0000-7000-8000-000000207403';
-- expect: error 42501
delete from org.join_request where id = '00000000-0000-7000-8000-000000207403';
-- role: superuser
-- expect: error 23514 message=an ended request never changes
update org.join_request set phone = '\x01' where id = '00000000-0000-7000-8000-000000207403';
