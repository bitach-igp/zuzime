Task: T-1700 · Branch: claude/t-1700-otp-start-release · Needs: docker
Why: Migration identity/0020 grants club_app delete on identity.otp_start, so a refused sign-in code start can take its own row back. PGlite passes the tests; the apply and the grant must be seen once on a fresh postgres:16 on the PC before any process starts with `PROVIDER_AUTH_OTP=eum-sms`. Each statement whose success another depends on, and each deliberately failing statement, is in its own `-c` call (one `-c` is one transaction). Nothing here is a real member or phone: the values are placeholders.
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. docker run --name kesher-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
4. Start-Sleep -Seconds 8
5. do { docker exec kesher-pg pg_isready -U postgres -d club; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Seconds 2 } while ($true)
6. Get-Content -Raw db/roles.sql | docker exec -i kesher-pg psql -U postgres -d club -v ON_ERROR_STOP=1
7. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
8. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
9. docker exec -i kesher-pg psql -U postgres -d club -c "select privilege_type from information_schema.role_table_grants where table_schema = 'identity' and table_name = 'otp_start' and grantee = 'club_app' order by privilege_type"
10. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.otp_start (phone_index, started_at) values (decode(repeat('11', 32), 'hex'), now()) returning id"
11. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.otp_start (phone_index, started_at) values (decode(repeat('11', 32), 'hex'), now()) returning id"
12. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; select count(*) as before_delete from identity.otp_start where phone_index = decode(repeat('11', 32), 'hex')"
13. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; delete from identity.otp_start where id = (select min(id) from identity.otp_start)"
14. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; select count(*) as after_delete from identity.otp_start where phone_index = decode(repeat('11', 32), 'hex')"
15. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update identity.otp_start set started_at = now()"
16. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; truncate identity.otp_start"
17. docker rm -f kesher-pg
Expected: step 5 ends with `accepting connections`. Step 7 prints `ok` for every schema, identity included; step 8 reports no pending migrations. Step 9 lists exactly `DELETE`, `INSERT` and `SELECT` (three rows). Steps 10 and 11 each print one id and `INSERT 0 1`. Step 12 prints 2. Step 13 prints `DELETE 1`. Step 14 prints 1. Steps 15 and 16 fail with `permission denied for table otp_start`.
Report back: the console output of steps 5 and 7 to 16.

## Result
PASS on main a71b3d56, fresh postgres:16 (Docker 29.10.1), 2026-12-19 (Asia/Jerusalem, ~22:20), run by the desktop checker.
- Step 5: `accepting connections`.
- Step 7: 58 migrations applied, `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent. Step 8: `No migration files to execute`, same ok list.
- Step 9: DELETE, INSERT, SELECT (3 rows).
- Steps 10 and 11: ids 1 and 2, `INSERT 0 1` each. Step 12: before_delete 2. Step 13: `DELETE 1`. Step 14: after_delete 1.
- Steps 15 and 16: `ERROR:  permission denied for table otp_start` (re-checked on a second fresh container with stderr captured).
- Step 17: container removed.
