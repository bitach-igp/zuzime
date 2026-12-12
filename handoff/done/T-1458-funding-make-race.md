Task: T-1458 · Branch: claude/t-1458 · Needs: docker
Why: the probe in `apps/api/src/institutions/crowded-keys.pg.test.ts` runs only against real Postgres 16 as `club_app` (two connection pools stand for two processes: `ops.vendor_idempotency` `putIfAbsent` must give exactly one winner per key, and two `CrowdedHostedFunding` routers on two ledgers over one fake must make one intent per key). PGlite is one connection and cannot overlap them. The file skips itself when either URL is missing, so a skipped run is a failure here.
Steps (from repo root, PowerShell on Windows unless stated; the passwords below are throwaways for this local container):
1. pnpm.cmd install --frozen-lockfile
2. docker run --name t1458-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5436:5432 -d postgres:16
3. Start-Sleep -Seconds 8
4. docker cp db/roles.sql t1458-pg:/roles.sql
5. docker exec t1458-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /roles.sql
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5436/club?sslmode=disable"
7. docker exec t1458-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_app password 'ci-only-it-password'"
8. docker exec t1458-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_app"
9. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5436/club?sslmode=disable"; $env:TEST_PG_URL_APP="postgres://club_app:ci-only-it-password@localhost:5436/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/institutions/crowded-keys.pg.test.ts --reporter=verbose --hookTimeout=60000
10. docker rm -f t1458-pg
Expected: step 6 prints `ok` for every schema; step 9 shows both R7 tests (R7a, R7b) passed, 0 skipped and 0 failed (a skip is a failure here). A fresh container per run is the safe default, though every key and owner in the file is random per run.
Report back: the console output of step 6 and the trimmed step 9 output (test names, the summary line), the date; then step 10.

## Result
PASS, 2026-12-11 (desktop checker, runner worktree at main 1b84721e, Docker 29.10.1, postgres:16, container t1458-pg removed).
- Step 6: `ok` for all 9 schemas (ledger, identity, org, billing, legal, addons, notify, audit, agent).
- Step 9: `crowded-keys.pg.test.ts` 2 passed, 0 skipped, 0 failed: R7a (20 pairs, one winner each) 101ms; R7b (two routers, two ledgers: one intent, one load id, loser retryable then replayed) 537ms.
- Step 10: container removed.
