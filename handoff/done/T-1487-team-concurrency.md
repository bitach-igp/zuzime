Task: T-1487 · Branch: claude/t-1487 · Needs: docker
Why: The two races of the staff management service (the two-admin floor lock on two concurrent approvals, and the account row lock on two concurrent proposals for one member) need two real Postgres 16 connections as club_app; PGlite has one. They live in apps/api/src/admin/staff-auth.pg.test.ts, which owns the shared database's active-admin count (its header), so this card adds no second file that would create staff admins. Nothing is deleted outside the throwaway container (t1487-pg, port 5527). Each statement whose success another depends on is its own command.
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name t1487-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5527:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i t1487-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5527/club?sslmode=disable"
5. docker exec -i t1487-pg psql -U postgres -d club -c "alter role club_app login password 'app'"
6. docker exec -i t1487-pg psql -U postgres -d club -c "alter role club_jit login password 'jit'"
7. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5527/club"; $env:TEST_PG_URL_APP="postgres://club_app:app@localhost:5527/club"; $env:TEST_PG_URL_JIT="postgres://club_jit:jit@localhost:5527/club"; pnpm --filter @zuz/api exec vitest run src/admin/staff-auth.pg.test.ts src/admin/staff-schema.pg.test.ts
8. docker rm -f t1487-pg
Expected: step 4 applies every migration with `ok`; step 7 passes with none skipped: staff-auth.pg.test.ts runs 3 tests (the T-1508 founding race, the T-1487 floor race (h2) where one of two concurrent removals is refused with "At least two active admins must remain", and the same-member proposal race (m) where the second is refused with "This change cannot be made now"), and staff-schema.pg.test.ts 16.
Report back: the output of step 7 (trimmed), the date, and any difference from the expected. Then step 8.

## Result
PASS, 2026-12-16 (Asia/Jerusalem ~10:50), runner worktree at main 01f5f89f, throwaway container t1487-pg (port 5527, removed).
- Step 4: every migration applied, `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent.
- Step 7: `Test Files 2 passed (2) | Tests 21 passed (21)`, none skipped. staff-auth.pg.test.ts (5 tests): the T-1508 founding race; both T-1487 floor-race cases (h2): A proposes removing B and C, C and B approve at once, exactly one succeeds; one approver on two connections approves two removals, exactly one succeeds; a proposal in flight when its proposer is suspended survives the expiry pass and its approval is refused; (m) two proposals for the same member on two connections, the account row lock lets one write and the other is a conflict. staff-schema.pg.test.ts: 16 passed.
- Differences from the expected: staff-auth.pg.test.ts runs 5 tests (the request says 3), all pass. Steps 5 and 6 are followed by `grant connect on database club to club_app, club_jit`, which the request omits (without it club_app cannot connect, see the T-1505 result).
- Container removed (step 8).
