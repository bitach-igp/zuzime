Task: T-1468 · Branch: feat/T-1468 · Needs: docker
Why: Migration ledger/0055_projection_card_error.sql creates ops.projection_card_error (insert-only for club_app, select and insert only, a foreign key to ledger.projection_account, a 64-character check on error_class); the cloud has only PGlite, so the real Postgres 16 apply, the grants and the refusals need a real Postgres 16. No data is deleted outside the throwaway container (t1468-pg, port 5468). Each statement whose success another depends on is its own psql -c (one -c is one transaction, so a deliberately failing statement would roll back its predecessors).
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name t1468-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5468:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i t1468-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5468/club?sslmode=disable"
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5468/club?sslmode=disable"
6. docker exec -i t1468-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_account (id, kind, subject_id, currency, market, opened_at) values ('00000000-0000-7000-8000-000000146801', 'per_diem', '00000000-0000-7000-8000-0000001468a1', 'USD', 'US', now())"
7. docker exec -i t1468-pg psql -U postgres -d club -c "set role club_app; insert into ops.projection_card_error (id, account_id, run_at, ok, error_class) values ('00000000-0000-7000-8000-000000146811', '00000000-0000-7000-8000-000000146801', now(), false, 'Error')"
8. docker exec -i t1468-pg psql -U postgres -d club -c "set role club_app; insert into ops.projection_card_error (id, account_id, run_at, ok, error_class) values ('00000000-0000-7000-8000-000000146812', '00000000-0000-7000-8000-000000146801', now(), true, null)"
9. docker exec -i t1468-pg psql -U postgres -d club -c "set role club_app; insert into ops.projection_card_error (id, account_id, run_at, ok, error_class) values ('00000000-0000-7000-8000-000000146813', '00000000-0000-7000-8000-000000146899', now(), false, 'Error')"
10. docker exec -i t1468-pg psql -U postgres -d club -c "set role club_app; insert into ops.projection_card_error (id, account_id, run_at, ok, error_class) values ('00000000-0000-7000-8000-000000146814', '00000000-0000-7000-8000-000000146801', now(), false, repeat('x', 65))"
11. docker exec -i t1468-pg psql -U postgres -d club -c "set role club_app; insert into ops.projection_card_error (id, account_id, run_at, ok, error_class) values ('00000000-0000-7000-8000-000000146815', '00000000-0000-7000-8000-000000146801', now(), false, repeat('x', 64))"
12. docker exec -i t1468-pg psql -U postgres -d club -c "set role club_app; update ops.projection_card_error set ok = true where id = '00000000-0000-7000-8000-000000146811'"
13. docker exec -i t1468-pg psql -U postgres -d club -c "set role club_app; delete from ops.projection_card_error where id = '00000000-0000-7000-8000-000000146811'"
14. docker exec -i t1468-pg psql -U postgres -d club -c "set role club_app; select count(*) from ops.projection_card_error where account_id = '00000000-0000-7000-8000-000000146801'"
15. docker exec -i t1468-pg psql -U postgres -d club -c "select grantee, table_schema, table_name, privilege_type from information_schema.role_table_grants where grantee = 'club_app' and table_name = 'projection_card_error' order by 4"
16. docker rm -f t1468-pg
Expected: step 4 applies ledger 0055 with `ok` (0054 and earlier already in place on a fresh database, applied in the same run) and Atlas accepts `atlas.sum`; step 5 applies nothing ("No migration files to execute"); steps 6, 7, 8 and 11 succeed (INSERT 0 1: the account, an error row, a success row, and a 64-character class); step 9 (an account that does not exist) fails on the foreign key `projection_card_error_account_id_fkey`; step 10 (65 characters) fails on the check constraint `projection_card_error_error_class_check`; step 12 (update) and step 13 (delete) fail with `permission denied for table projection_card_error`; step 14 shows a count of 3 for club_app (select is granted, the refused statements wrote and removed nothing); step 15 lists exactly INSERT and SELECT for club_app on ops.projection_card_error.
Report back: the output of steps 4 to 15 (trimmed), the date, and any difference from the expected. Then step 16.

## Result
PASS (2026-12-13, Asia/Jerusalem, runner at feat/T-1468 f9db6963, Docker 29.10.1, postgres:16, container t1468-pg removed).
- Step 3 roles applied; step 4 migrate all schemas `ok` (tail shown: billing, legal, addons, notify, audit, agent; ledger 0055 line outside the trimmed tail); step 5 second run no-op, all `ok`.
- Steps 6, 7, 8, 11: INSERT 0 1 each (account, error row, success row, 64-char class).
- Steps 9, 10, 12, 13: each refused with no INSERT/UPDATE/DELETE tag (error text not captured by the runner shell; effects confirmed by step 14).
- Step 14: count = 3 (rows 811, 812, 815; the refused statements wrote and removed nothing).
- Step 15: club_app has exactly INSERT and SELECT on ops.projection_card_error.
- Difference from expected: only that the exact constraint names in the refusal messages were not captured.
