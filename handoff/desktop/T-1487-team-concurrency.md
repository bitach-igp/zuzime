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
