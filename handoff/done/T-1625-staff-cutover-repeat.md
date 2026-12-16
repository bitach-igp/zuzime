Task: T-1625 · Branch: claude/t-1625 · Needs: docker
Why: Migration ledger/0058_staff_cutover_expiry_repeat.sql repeats the 0057 expiry of open ops.approval_request rows whose requester or decider has the pre-cut-over staff id shape (uuid version 8, variant 10, not an identity.staff_account id). The cloud has only PGlite, so the real Postgres 16 run, with Atlas accepting atlas.sum, needs the PC. Every write goes to a throwaway container (t1625-pg, port 5525) holding invented rows; no real environment is read or written, and nothing is deleted outside that container and the one directory created in the repo (t1625-base, removed in step 18). No password, payment or deploy is asked for: the password below is a throwaway value for a loopback database. Each statement whose success another depends on is its own command.
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name t1625-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5525:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i t1625-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. git worktree add --detach t1625-base (git merge-base HEAD origin/main)
5. pnpm --dir t1625-base install --frozen-lockfile
6. cd t1625-base; node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5525/club?sslmode=disable"; cd ..
7. docker exec -i t1625-pg psql -U postgres -d club -c "insert into ops.approval_request (id, kind, subject, scope, required, requested_by, status, expires_at) values ('0192a000-0000-7000-8000-000000001a01', 'flag_flip', 't1625:legacy-open', 'platform', 2, '0192a000-0000-8000-8000-000000001a02', 'awaiting_second_approval', now() + interval '1 day')"
8. docker exec -i t1625-pg psql -U postgres -d club -c "insert into ops.approval_request (id, kind, subject, scope, required, requested_by, status, expires_at, decided_at) values ('0192a000-0000-7000-8000-000000001a03', 'flag_flip', 't1625:legacy-decided', 'platform', 2, '0192a000-0000-8000-8000-000000001a02', 'approved', now() + interval '1 day', now())"
9. docker exec -i t1625-pg psql -U postgres -d club -c "insert into ops.approval_request (id, kind, subject, scope, required, requested_by, status, expires_at) values ('0192a000-0000-7000-8000-000000001a04', 'flag_flip', 't1625:v7-open', 'platform', 2, '0192a000-0000-7000-8000-000000001a05', 'pending', now() + interval '1 day')"
10. docker exec -i t1625-pg psql -U postgres -d club -c "insert into ops.approval_request (id, kind, subject, scope, required, requested_by, status, expires_at, payload) values ('0192a000-0000-7000-8000-000000001a06', 'zuz_staff_change', 'zuz_staff:0192a000-0000-7000-8000-000000001a07:0192a000-0000-7000-8000-000000001a08', 'platform', 2, '0192a000-0000-8000-8000-000000001a02', 'pending', now() + interval '1 day', jsonb_build_object('staffId','0192a000-0000-7000-8000-000000001a07','change','invite','proposedBy','0192a000-0000-8000-8000-000000001a02'))"
11. docker exec -i t1625-pg psql -U postgres -d club -c "select status, count(*) from ops.approval_request group by status order by status"
12. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5525/club?sslmode=disable"
13. docker exec -i t1625-pg psql -U postgres -d club -c "select status, count(*) from ops.approval_request group by status order by status"
14. docker exec -i t1625-pg psql -U postgres -d club -c "select id, status, decided_at is not null as decided from ops.approval_request order by id"
15. Get-Content -Raw db/migrations/ledger/0058_staff_cutover_expiry_repeat.sql | docker exec -i t1625-pg psql -U postgres -d club -v ON_ERROR_STOP=1
16. docker exec -i t1625-pg psql -U postgres -d club -c "select status, count(*) from ops.approval_request group by status order by status"
17. docker rm -f t1625-pg
18. git worktree remove --force t1625-base
Expected: step 6 applies every migration through 0057 and prints ok (the merge base carries 0057; if it does not, say so and stop); steps 7 to 10 each print INSERT 0 1 (the ids and subjects are invented; nothing is read from a real environment); step 11 shows approved 1, pending 2 (a v7 request and the invite change), awaiting_second_approval 1, plus whatever the migrations seed (expect nothing else); step 12 applies only 0058_staff_cutover_expiry_repeat with ok and Atlas accepts atlas.sum (this repository's lead has refreshed it; if Atlas refuses the hash, report that and stop); step 13 shows two fewer open rows and 2 expired (the legacy-shaped open request 1a01, and the invite change 1a06 whose requester has the legacy shape), the v7 request still pending, the decided one still approved; step 14 lists each row with decided true for the two expired ones, and 1a03 (approved) and 1a04 (v7, pending) unchanged with decided as before (1a03 true, 1a04 false); step 15 succeeds (DO) and step 16 equals step 13 (the migration is safe to run again). The expired invite change has no identity.staff_account row here (the seed inserts only the request): the removal of the never-enrolled account of such an invite is the team sweep's job and is proven by the PGlite tests in apps/api/src/admin/team.test.ts, not by this run.
Report back: the outputs of steps 11, 13, 14 and 16 (trimmed), the date, and any difference from the expected. Then steps 17 and 18, and move this request to `handoff/done/` with the `## Result` section.

## Result
PASS, 2026-12-16 (Asia/Jerusalem ~10:45), runner worktree at main 01f5f89f, throwaway container t1625-pg (port 5525, removed), worktree t1625-base removed.
- Difference from the request: step 4 says `git merge-base HEAD origin/main`, which on main is main itself (it already carries 0058), so the base was the commit before the card, 2b701c32 (carries 0057, not 0058). Steps 5 and 6 then applied every migration through 0057 with `ok`.
- Steps 7 to 10: `INSERT 0 1` four times.
- Step 11: approved 1, awaiting_second_approval 1, pending 2.
- Step 12 (repo root, main): `Migrating to version 0058 from 0057 (1 migrations in total)`, `-- migrating version 0058`, `ok` for all nine schemas; Atlas accepted atlas.sum.
- Step 13: approved 1, expired 2, pending 1.
- Step 14: 1a01 expired decided t; 1a03 approved decided t; 1a04 pending decided f; 1a06 expired decided t.
- Step 15: `DO`. Step 16: approved 1, expired 2, pending 1 (equal to step 13, so the migration is safe to run again).
- Steps 17 and 18 done (container and worktree removed).
