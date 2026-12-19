Task: T-1692 · Branch: claude/t-1692-auth-otp-leg · Needs: docker
Why: Migration identity/0019 adds identity.otp_challenge (the hashed one-time codes of the SMS sign-in leg). PGlite passes the tests; the apply and its grants must be seen once on a fresh postgres:16 on the PC before any process starts with `PROVIDER_AUTH_OTP=eum-sms`. club_app gets select, insert and delete, and update only on the two columns that change (attempts_left, closed_at). Each statement whose success another depends on, and each deliberately failing statement, is in its own `-c` call (one `-c` is one transaction). Nothing here is a real member, phone or code: the values are placeholders.
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. docker run --name kesher-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
4. Start-Sleep -Seconds 8
5. do { docker exec kesher-pg pg_isready -U postgres -d club; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Seconds 2 } while ($true)
6. Get-Content -Raw db/roles.sql | docker exec -i kesher-pg psql -U postgres -d club -v ON_ERROR_STOP=1
7. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
8. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
9. docker exec -i kesher-pg psql -U postgres -d club -c "select column_name, data_type, is_nullable from information_schema.columns where table_schema = 'identity' and table_name = 'otp_challenge' order by ordinal_position"
10. docker exec -i kesher-pg psql -U postgres -d club -c "select grantee, privilege_type, column_name from information_schema.column_privileges where table_schema = 'identity' and table_name = 'otp_challenge' and grantee = 'club_app' and privilege_type = 'UPDATE' order by column_name"
11. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.otp_challenge (otp_id, phone_sealed, phone_index, code_hash, expires_at, attempts_left, created_at) values ('otp_t1692_a', decode('00', 'hex'), decode(repeat('11', 32), 'hex'), decode(repeat('22', 32), 'hex'), now() + interval '5 minutes', 5, now())"
12. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update identity.otp_challenge set attempts_left = attempts_left - 1 where otp_id = 'otp_t1692_a' and closed_at is null and attempts_left > 0 returning attempts_left"
13. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update identity.otp_challenge set closed_at = now() where otp_id = 'otp_t1692_a' and closed_at is null"
14. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update identity.otp_challenge set closed_at = now() where otp_id = 'otp_t1692_a' and closed_at is null"
15. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update identity.otp_challenge set code_hash = decode(repeat('33', 32), 'hex') where otp_id = 'otp_t1692_a'"
16. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update identity.otp_challenge set expires_at = now() where otp_id = 'otp_t1692_a'"
17. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update identity.otp_challenge set phone_index = decode(repeat('44', 32), 'hex') where otp_id = 'otp_t1692_a'"
18. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.otp_challenge (otp_id, phone_sealed, phone_index, code_hash, expires_at, attempts_left, created_at) values ('otp_t1692_b', decode('00', 'hex'), decode(repeat('11', 32), 'hex'), decode('2222', 'hex'), now(), 5, now())"
19. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.otp_challenge (otp_id, phone_sealed, phone_index, code_hash, expires_at, attempts_left, created_at) values ('otp_t1692_c', decode('00', 'hex'), decode('1111', 'hex'), decode(repeat('22', 32), 'hex'), now(), 5, now())"
20. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.otp_challenge (otp_id, phone_sealed, phone_index, code_hash, expires_at, attempts_left, created_at) values ('otp_t1692_d', decode('00', 'hex'), decode(repeat('11', 32), 'hex'), decode(repeat('22', 32), 'hex'), now(), -1, now())"
21. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; select count(*) as since_an_hour from identity.otp_challenge where created_at >= now() - interval '1 hour' and phone_index = decode(repeat('11', 32), 'hex')"
22. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; truncate identity.otp_challenge"
23. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; delete from identity.otp_challenge where otp_id = 'otp_t1692_a'"
24. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; select count(*) as left_over from identity.otp_challenge"
25. docker rm -f kesher-pg
Expected: step 5 ends with `accepting connections`. Step 7 prints `ok` for every schema, identity included; step 8 reports no pending migrations. Step 9 lists otp_id, phone_sealed, phone_index, code_hash, expires_at, attempts_left, created_at, closed_at (closed_at is the only nullable one). Step 10 lists exactly two rows, attempts_left and closed_at. Step 11 prints `INSERT 0 1`. Step 12 prints attempts_left 4 and `UPDATE 1`. Step 13 prints `UPDATE 1`; step 14 prints `UPDATE 0` (a closed challenge closes once). Steps 15, 16 and 17 fail with `permission denied for table otp_challenge`. Step 18 fails with `violates check constraint "otp_challenge_code_hash_check"`, step 19 with `violates check constraint "otp_challenge_phone_index_check"`, step 20 with `violates check constraint "otp_challenge_attempts_left_check"`. Step 21 prints 1. Step 22 fails with `permission denied for table otp_challenge`. Step 23 prints `DELETE 1`. Step 24 prints 0.
Report back: the console output of steps 5 and 7 to 24.

## Result
PASS on main 00fd65fa, 2026-12-19 (Asia/Jerusalem, hourly desktop checker), fresh postgres:16 in Docker on the PC (Docker Desktop had to be started first).
- Steps 1-2 ok (install, tokens build). Step 5: `accepting connections`. Step 6: roles.sql applied (ALTER ROLE x5).
- Step 7: all 58 migrations applied, `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent. Step 8: `No migration files to execute` for every schema, identity included.
- Step 9: otp_id, phone_sealed, phone_index, code_hash, expires_at, attempts_left, created_at (NOT NULL); closed_at (nullable, the only one).
- Step 10: exactly two rows, club_app UPDATE on attempts_left and closed_at.
- Step 11 `INSERT 0 1`. Step 12 attempts_left 4, `UPDATE 1`. Step 13 `UPDATE 1`; step 14 `UPDATE 0`.
- Steps 15, 16, 17: `ERROR: permission denied for table otp_challenge`.
- Step 18: `violates check constraint "otp_challenge_code_hash_check"`; step 19: `"otp_challenge_phone_index_check"`; step 20: `"otp_challenge_attempts_left_check"`.
- Step 21: since_an_hour = 1. Step 22 (truncate): `permission denied for table otp_challenge`. Step 23: `DELETE 1`. Step 24: left_over = 0. Step 25: container removed.
Every expected line matched. Full log on the PC: 06-ops\t1692.
