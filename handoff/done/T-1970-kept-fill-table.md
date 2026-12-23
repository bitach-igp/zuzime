Task: T-1970 · Branch: claude/t-1970-finance-ends-conversion · Needs: docker
Why: Migration ledger/0066 adds the insert-only table `ops.fx_hedge_fill` (and the approval-kind migration of the earlier request is now ledger/0065); the cloud build applied it to its own Postgres 16, and this run asks for the same on a fresh postgres:16. Everything is written to a throwaway container (t1970-pg, port 5570); no real environment is read or written. The password below is a throwaway value for a loopback database. Each statement is its own `-c` call.
Steps (from repo root, PowerShell on Windows unless stated):
0. $OutputEncoding = New-Object System.Text.UTF8Encoding $false
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. docker run --name t1970-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5570:5432 -d postgres:16
4. do { docker exec t1970-pg pg_isready -U postgres -d club; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Seconds 2 } while ($true)
5. Get-Content -Raw db/roles.sql | docker exec -i t1970-pg psql -U postgres -d club -v ON_ERROR_STOP=1
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5570/club?sslmode=disable"
7. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5570/club?sslmode=disable"
8. docker exec -i t1970-pg psql -U postgres -d club -c "select privilege_type from information_schema.role_table_grants where table_schema = 'ops' and table_name = 'fx_hedge_fill' and grantee = 'club_app' order by 1"
9. docker rm -f t1970-pg
Expected: Step 6: `ok` for every schema, ledger through 0066, and Atlas accepts atlas.sum (if it refuses the hash, report that and stop). Step 7: no pending migrations. Step 8: exactly INSERT and SELECT.
Report back: the console output of steps 6 to 8, and the date.

## Result
Done 2026-12-23 (Asia/Jerusalem), docker 29.10.1, branch head 1c46f9195, fresh postgres:16 (t1970-pg, removed after).
- Step 6: `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent (ledger applied 2 migrations, 16 sql statements; Atlas accepted atlas.sum).
- Step 7: "No migration files to execute" for every schema, all `ok`.
- Step 8: privilege_type = INSERT, SELECT (2 rows), as expected.
