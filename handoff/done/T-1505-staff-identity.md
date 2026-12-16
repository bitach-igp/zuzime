Task: T-1505 · Branch: claude/t-1505 · Needs: docker
Why: Migrations identity/0018_staff_identity.sql (five insert/update-only staff tables, the wider passkey_ceremony kind check) and ledger/0056_staff_change_approval_kind.sql need a real Postgres 16 apply, and the grants (no DELETE for club_app, nothing for club_jit) can only be shown with real roles. Nothing is deleted outside the throwaway container (t1505-pg, port 5525). Each statement whose success another depends on is its own psql -c (one -c is one transaction, so a deliberately failing statement would roll back its predecessors).
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name t1505-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5525:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i t1505-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5525/club?sslmode=disable"
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5525/club?sslmode=disable"
6. docker exec -i t1505-pg psql -U postgres -d club -c "alter role club_app login password 'app'"
7. docker exec -i t1505-pg psql -U postgres -d club -c "alter role club_jit login password 'jit'"
8. docker exec -i t1505-pg psql -U postgres -d club -c "set role club_app; delete from identity.staff_account"
9. docker exec -i t1505-pg psql -U postgres -d club -c "set role club_app; delete from identity.staff_role"
10. docker exec -i t1505-pg psql -U postgres -d club -c "set role club_app; delete from identity.staff_passkey"
11. docker exec -i t1505-pg psql -U postgres -d club -c "set role club_app; delete from identity.staff_session"
12. docker exec -i t1505-pg psql -U postgres -d club -c "set role club_app; delete from identity.staff_invite"
13. docker exec -i t1505-pg psql -U postgres -d club -c "set role club_jit; select 1 from identity.staff_account"
14. docker exec -i t1505-pg psql -U postgres -d club -c "set role club_jit; select 1 from identity.staff_session"
15. docker exec -i t1505-pg psql -U postgres -d club -c "select grantee, table_name, privilege_type from information_schema.role_table_grants where table_schema = 'identity' and table_name like 'staff_%' and grantee in ('club_app','club_jit','club_readonly') order by 2, 1, 3"
16. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5525/club"; $env:TEST_PG_URL_APP="postgres://club_app:app@localhost:5525/club"; $env:TEST_PG_URL_JIT="postgres://club_jit:jit@localhost:5525/club"; pnpm --filter @zuz/api exec vitest run src/admin/staff-schema.pg.test.ts
17. docker rm -f t1505-pg
Expected: step 4 applies identity 0018 and ledger 0056 with `ok` (earlier migrations in the same run on a fresh database) and Atlas accepts both atlas.sum files; step 5 applies nothing ("No migration files to execute"); steps 8 to 12 each fail with `permission denied for table staff_...`; steps 13 and 14 fail with `permission denied for schema identity` (club_jit has no USAGE on the schema); step 15 lists INSERT, SELECT and UPDATE for club_app on each of the five tables and nothing for club_jit or club_readonly; step 16 passes (16 tests: 5 delete refusals, 5 club_jit refusals, 5 club_jit no-table-privilege checks, 1 insert, update and select) with none skipped.
Report back: the output of steps 4 to 16 (trimmed, including the error text of the refused steps 8 to 14), the date, and any difference from the expected. Then step 17.

## Result
PASS, 2026-12-16 (Asia/Jerusalem ~10:35), runner worktree at main 01f5f89f, throwaway container t1505-pg (port 5525, removed).
- Step 4: every migration applied with `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent (identity 0018 and ledger 0056 included; Atlas accepted both atlas.sum). Step 5: "No migration files to execute" for all nine.
- Steps 8 to 12: each `ERROR:  permission denied for table staff_account | staff_role | staff_passkey | staff_session | staff_invite`.
- Steps 13 and 14: `ERROR:  permission denied for schema identity`.
- Step 15: club_app has INSERT, SELECT, UPDATE on each of the five tables (15 rows); no row for club_jit or club_readonly.
- Step 16: `Test Files 1 passed (1) | Tests 16 passed (16)`, none skipped.
- Difference from the request: the first run of step 16 failed 1 of 16 (`club_app can insert, update and select a staff account`: `permission denied for database "club"`), because club_app and club_jit had no CONNECT on the throwaway database (the five delete refusals passed only because a failed connect is also 42501). The throwaway container was recreated and `grant connect on database club to club_app, club_jit` was added after step 7 (same fix as the T-1237, T-1261 and T-1348 handoffs); the second run passed 16 of 16. Suggest adding that step to the request template.
- Container removed (step 17).
