Task: T-1464 · Branch: feat/T-1464 · Needs: docker
Why: Migration ledger/0053_projection_slice_failure.sql creates ops.projection_slice_failure (insert-only for club_app, select and insert only, a foreign key to ledger.projection_account); the cloud has only PGlite, so the real Postgres 16 apply, the grants and the refusals need a real Postgres 16. No data is deleted outside the throwaway container (t1464-pg, port 5464). Each statement whose success another depends on is its own psql -c (one -c is one transaction, so a deliberately failing statement would roll back its predecessors).
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name t1464-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5464:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i t1464-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5464/club?sslmode=disable"
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5464/club?sslmode=disable"
6. docker exec -i t1464-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_account (id, kind, subject_id, currency, market, opened_at) values ('00000000-0000-7000-8000-000000146401', 'per_diem', '00000000-0000-7000-8000-0000001464a1', 'USD', 'US', now())"
7. docker exec -i t1464-pg psql -U postgres -d club -c "set role club_app; insert into ops.projection_slice_failure (id, account_id, grid_start, run_at, ok) values ('00000000-0000-7000-8000-000000146411', '00000000-0000-7000-8000-000000146401', '2026-11-19T00:00:00Z', now(), false)"
8. docker exec -i t1464-pg psql -U postgres -d club -c "set role club_app; insert into ops.projection_slice_failure (id, account_id, grid_start, run_at, ok) values ('00000000-0000-7000-8000-000000146412', '00000000-0000-7000-8000-000000146401', '2026-11-19T00:00:00Z', now(), true)"
9. docker exec -i t1464-pg psql -U postgres -d club -c "set role club_app; insert into ops.projection_slice_failure (id, account_id, grid_start, run_at, ok) values ('00000000-0000-7000-8000-000000146413', '00000000-0000-7000-8000-000000146499', '2026-11-19T00:00:00Z', now(), false)"
10. docker exec -i t1464-pg psql -U postgres -d club -c "set role club_app; update ops.projection_slice_failure set ok = true where id = '00000000-0000-7000-8000-000000146411'"
11. docker exec -i t1464-pg psql -U postgres -d club -c "set role club_app; delete from ops.projection_slice_failure where id = '00000000-0000-7000-8000-000000146411'"
12. docker exec -i t1464-pg psql -U postgres -d club -c "set role club_app; select count(*) from ops.projection_slice_failure where account_id = '00000000-0000-7000-8000-000000146401'"
13. docker exec -i t1464-pg psql -U postgres -d club -c "select grantee, table_schema, table_name, privilege_type from information_schema.role_table_grants where grantee = 'club_app' and table_name = 'projection_slice_failure' order by 4"
14. docker rm -f t1464-pg
Expected: step 4 applies ledger 0053 with `ok` (0052 and earlier already in place on a fresh database, applied in the same run) and Atlas accepts `atlas.sum`; step 5 applies nothing ("No migration files to execute"); steps 6, 7 and 8 succeed (INSERT 0 1), the failure row and the success row; step 9 (an account that does not exist) fails on the foreign key `projection_slice_failure_account_id_fkey`; step 10 (update) and step 11 (delete) fail with `permission denied for table projection_slice_failure`; step 12 shows a count of 2 for club_app (select is granted, the refused statements wrote and removed nothing); step 13 lists exactly INSERT and SELECT for club_app on ops.projection_slice_failure.
Report back: the output of steps 4 to 13 (trimmed), the date, and any difference from the expected. Then step 14.

## Result
PASS, run 2026-12-13 (Asia/Jerusalem) in the desktop runner worktree at 32202abf, Docker 29.10.1, postgres:16; container t1464-pg removed afterwards. Every step behaved as expected, no differences.
- Step 4: migrations applied through version 0053 (ledger 0053 `ok`, atlas.sum accepted); step 5: "No migration files to execute".
- Steps 6, 7, 8: `INSERT 0 1` each (projection account, failure row, success row).
- Step 9 (unknown account): `ERROR: insert or update on table "projection_slice_failure" violates foreign key constraint "projection_slice_failure_account_id_fkey"`, `Key (account_id)=(...146499) is not present in table "projection_account"`.
- Steps 10 and 11 (update, delete): `ERROR: permission denied for table projection_slice_failure`.
- Step 12: count = 2.
- Step 13: club_app has exactly INSERT and SELECT on ops.projection_slice_failure.
