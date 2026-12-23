Task: T-1966 · Branch: claude/t-1966-conversion-list · Needs: docker
Why: Migration ledger/0063 builds the partial index ops.transfer_fx_created_idx CONCURRENTLY (the file opts out of Atlas's transaction with `-- atlas:txmode none`) for the FX sweep's select of conversions still `created`; the cloud build applied it to its own Postgres 16, and this run asks for the plan on a fresh postgres:16 with data. Everything is written to a throwaway container (t1966-pg, port 5566) holding invented rows; no real environment is read or written. The password below is a throwaway value for a loopback database. Each statement is its own `-c` call.
Steps (from repo root, PowerShell on Windows unless stated):
0. $OutputEncoding = New-Object System.Text.UTF8Encoding $false
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. docker run --name t1966-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5566:5432 -d postgres:16
4. do { docker exec t1966-pg pg_isready -U postgres -d club; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Seconds 2 } while ($true)
5. Get-Content -Raw db/roles.sql | docker exec -i t1966-pg psql -U postgres -d club -v ON_ERROR_STOP=1
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5566/club?sslmode=disable"
7. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5566/club?sslmode=disable"
8. docker exec -i t1966-pg psql -U postgres -d club -c "select i.indexrelid::regclass as idx, i.indisvalid, pg_get_indexdef(i.indexrelid) from pg_index i where i.indexrelid = 'ops.transfer_fx_created_idx'::regclass"
9. docker exec -i t1966-pg psql -U postgres -d club -c "insert into ops.transfer (id, idempotency_key, kind, amount_minor, currency, state, market, created_at, updated_at) select gen_random_uuid(), 'idx-' || g, case when g % 10 = 0 then 'fx' else 'p2p' end, 100, 'USD', case when g % 1000 = 0 then 'created' when g % 2 = 0 then 'settled' else 'failed' end, 'IL', now() - make_interval(mins => g), now() - make_interval(mins => g) from generate_series(1, 50000) g"
10. docker exec -i t1966-pg psql -U postgres -d club -c "analyze ops.transfer"
11. docker exec -i t1966-pg psql -U postgres -d club -c "explain select t.id from ops.transfer t where t.kind = 'fx' and t.state = 'created' and t.updated_at <= now() - interval '330 seconds' order by t.updated_at limit 100"
12. docker rm -f t1966-pg
Expected: Step 6: `ok` for every schema, ledger through 0063, and Atlas accepts atlas.sum (if it refuses the hash, report that and stop). Step 7: no pending migrations. Step 8: one valid (indisvalid = t) partial btree index on (updated_at) with the predicate `WHERE ((kind = 'fx'::text) AND (state = 'created'::text))`. Step 9: INSERT 0 50000. Step 11: names `transfer_fx_created_idx` (an Index Scan or a Bitmap Index Scan on it) and shows no `Seq Scan on transfer`.
Report back: the console output of steps 6 to 11, and the date.

## Result
Done 2026-12-23 (Asia/Jerusalem, desktop checker), runner worktree at main 3d8c4c1e (includes migration ledger/0063), fresh postgres:16 container t1966-pg (removed afterwards).
- Step 6: `ok` for ledger (2 migrations, 16 sql statements), identity, org, billing, legal, addons, notify, audit, agent.
- Step 7: "No migration files to execute" for every schema (nothing pending).
- Step 8: `ops.transfer_fx_created_idx | indisvalid = t | CREATE INDEX transfer_fx_created_idx ON ops.transfer USING btree (updated_at) WHERE ((kind = 'fx'::text) AND (state = 'created'::text))`.
- Step 9: INSERT 0 50000. Step 10: ANALYZE.
- Step 11: `Limit -> Index Scan using transfer_fx_created_idx on transfer t (cost=0.14..8.25 rows=6) Index Cond: (updated_at <= (now() - '00:05:30'::interval))`; no Seq Scan.
