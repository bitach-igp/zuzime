-- Migration org/0017: org.kyb_identity_check, insert-only for club_app (REQ-INS-011).
-- case: kyb_identity_check: a note is required, a reference is not, a repeat key is refused, no update or delete
-- role: superuser
-- expect: ok 1
insert into org.institution (id, name, market) values ('23110000-0000-7000-8000-000000000001', 'T-2311 school', 'IL');
-- expect: ok 1
insert into org.kyb_person (id, institution_id, full_name, roles, created_by, created_at) values ('23110000-0000-7000-8000-000000000002', '23110000-0000-7000-8000-000000000001', 'Example', '{control}', '23110000-0000-7000-8000-000000000003', now());
-- role: club_app
-- expect: ok 1
insert into org.kyb_identity_check (id, person_id, idempotency_key, note, recorded_by, recorded_at) values ('23110000-0000-7000-8000-000000000004', '23110000-0000-7000-8000-000000000002', 't2311-probe', 'Bank portal', '23110000-0000-7000-8000-000000000003', now());
-- expect: error 23505 constraint=kyb_identity_check_idempotency_key_key
insert into org.kyb_identity_check (id, person_id, idempotency_key, note, recorded_by, recorded_at) values ('23110000-0000-7000-8000-000000000005', '23110000-0000-7000-8000-000000000002', 't2311-probe', 'Bank portal', '23110000-0000-7000-8000-000000000003', now());
-- expect: error 23514 constraint=kyb_identity_check_note_check
insert into org.kyb_identity_check (id, person_id, idempotency_key, note, recorded_by, recorded_at) values ('23110000-0000-7000-8000-000000000006', '23110000-0000-7000-8000-000000000002', 't2311-probe-2', '', '23110000-0000-7000-8000-000000000003', now());
-- expect: error 42501
update org.kyb_identity_check set note = 'x' where idempotency_key = 't2311-probe';
-- expect: error 42501
delete from org.kyb_identity_check where idempotency_key = 't2311-probe';
