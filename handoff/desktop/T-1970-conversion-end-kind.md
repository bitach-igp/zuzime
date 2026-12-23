Task: T-1970 · Branch: claude/t-1970-finance-ends-conversion · Needs: docker
Why: Migration ledger/0064 replaces `approval_request_kind_check` with a list that adds `fx_conversion_end` (NOT VALID); the cloud build applied it to its own Postgres 16, and this run asks for the same on a fresh postgres:16. Ledger/0065 adds the insert-only table `ops.fx_hedge_fill`. Everything is written to a throwaway container (t1970-pg, port 5570) holding invented rows; no real environment is read or written. The password below is a throwaway value for a loopback database. Each statement is its own `-c` call.
Steps (from repo root, PowerShell on Windows unless stated):
0. $OutputEncoding = New-Object System.Text.UTF8Encoding $false
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. docker run --name t1970-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5570:5432 -d postgres:16
4. do { docker exec t1970-pg pg_isready -U postgres -d club; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Seconds 2 } while ($true)
5. Get-Content -Raw db/roles.sql | docker exec -i t1970-pg psql -U postgres -d club -v ON_ERROR_STOP=1
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5570/club?sslmode=disable"
7. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5570/club?sslmode=disable"
8. docker exec -i t1970-pg psql -U postgres -d club -c "select pg_get_constraintdef(oid) from pg_constraint where conname = 'approval_request_kind_check'"
9. docker exec -i t1970-pg psql -U postgres -d club -c "insert into ops.approval_request (id, kind, subject, required, scope, requested_by, status, expires_at) values (gen_random_uuid(), 'fx_conversion_end', 'handoff-1', 2, 'platform', gen_random_uuid(), 'pending', now() + interval '1 day')"
10. docker exec -i t1970-pg psql -U postgres -d club -c "insert into ops.approval_request (id, kind, subject, required, scope, requested_by, status, expires_at) values (gen_random_uuid(), 'no_such_kind', 'handoff-2', 2, 'platform', gen_random_uuid(), 'pending', now() + interval '1 day')"
11. docker exec -i t1970-pg psql -U postgres -d club -c "select privilege_type from information_schema.role_table_grants where table_schema = 'ops' and table_name = 'fx_hedge_fill' and grantee = 'club_app' order by 1"
12. docker rm -f t1970-pg
Expected: Step 6: `ok` for every schema, ledger through 0065, and Atlas accepts atlas.sum (if it refuses the hash, report that and stop). Step 7: no pending migrations. Step 8: the list ends with `'fx_conversion_end'::text` and the definition says NOT VALID. Step 9: INSERT 0 1. Step 10: refused by `approval_request_kind_check`. Step 11: exactly INSERT and SELECT.
Report back: the console output of steps 6 to 11, and the date.
