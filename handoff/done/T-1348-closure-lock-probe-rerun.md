Task: T-1348 · Branch: main · Needs: docker
Why: the probe in `apps/api/src/wallet/closure-lock.pg.test.ts` runs only against real Postgres 16 (two pooled connections as club_app, row-lock barriers on identity.user_account); PGlite is one connection. CI's `postgres` job also runs it; this is the desktop confirmation. The file skips itself when either URL is missing, so a skipped run is a failure here.
Re-run: the 2026-12-09 run (claude/t-1348 @ df083d66) was Blocked, see `handoff/done/T-1348-closure-lock-probe.md`. T-1397 (#795) then reworked the probe. Run it from current `main`; on a cloud Postgres 16 on 2026-12-11 at main 0297d948 it passed 12/12 with `T-1348 rounds: 10 closed-first, 10 claim-first` and `T-1353 rounds: 10 closed-first, 10 open-first (open_unconfirmed 10)`. Branch is merged, so answer on `handoff/T-1348-result` per README.
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm.cmd install --frozen-lockfile
2. docker run --name t1348-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
3. Start-Sleep -Seconds 8
4. docker cp db/roles.sql t1348-pg:/roles.sql
5. docker exec t1348-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /roles.sql
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
7. docker exec t1348-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_app password 'ci-only-it-password'"
8. docker exec t1348-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_app"
9. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5433/club?sslmode=disable"; $env:TEST_PG_URL_APP="postgres://club_app:ci-only-it-password@localhost:5433/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/wallet/closure-lock.pg.test.ts --reporter=verbose --hookTimeout=60000
10. docker rm -f t1348-pg
Expected: step 6 prints `ok` for every schema; step 9 shows every test passed (12) with 0 skipped and 0 failed. It prints exactly `T-1348 rounds: 10 closed-first, 10 claim-first`. Any other split, or a zero on either side, is a failure to report, not a pass (T-1397 forces both orders).
Report back: the console output of step 6 and the trimmed step 9 output (test names, the summary lines, the `T-1348 rounds:` line), the date; then step 10.

## Result
PASS, 2026-12-11 (runner worktree at main 57fde0dc, Docker 29.10.1, postgres:16, container t1348-pg removed). Matches Expected.
- Step 1: `pnpm install --frozen-lockfile` done.
- Step 6: `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent.
- Step 9: Test Files 1 passed (1); Tests 12 passed (12), 0 skipped, 0 failed; Duration 19.50s.
  - `T-1348 rounds: 10 closed-first, 10 claim-first`
  - `T-1353 rounds: 10 closed-first, 10 open-first (open_unconfirmed 10)`
  - Cases (a), (b), (a'), (c) both orders, (c') both orders, (d), (e) both orders all passed.
- Step 10: container removed.
