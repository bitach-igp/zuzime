Task: T-1494 · Branch: claude/t-1494 · Needs: docker
Why: Migration ledger/0057_staff_cutover_expiry.sql updates ops.approval_request (expires open requests whose requester or decider has the pre-cut-over staff id shape: uuid version 8, variant 10, not an identity.staff_account id). The cloud has only PGlite, so the real Postgres 16 run, over a database seeded by the demo with the code from before this card, needs the PC. The pre-card code is the commit this branch was cut from (f759ec0c). Nothing is deleted outside the throwaway container (t1494-pg, port 5524) and the one directory created inside the repo (t1494-pre, removed in step 22). No password, payment or deploy is asked for: the keys below are throwaway development values for a loopback database. Each statement whose success another depends on is its own command.
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name t1494-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5524:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i t1494-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. git worktree add --detach t1494-pre f759ec0c
5. pnpm --dir t1494-pre install --frozen-lockfile
6. cd t1494-pre; node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5524/club?sslmode=disable"; cd ..
7. cd t1494-pre\apps\demo; node --input-type=module -e "import {generateKeyPair,exportJWK} from 'jose'; const k = await generateKeyPair('ES256', {extractable: true}); console.log(\"STAFF_JWKS='\" + JSON.stringify({keys: [{...await exportJWK(k.publicKey), kid: 'local-staff-1', alg: 'ES256', use: 'sig'}]}) + \"'\"); console.log(\"ADMIN_API_SIGNING_KEY='\" + JSON.stringify(await exportJWK(k.privateKey)) + \"'\");" > ..\..\.env.local-staff; cd ..\..\..
8. $env:APP_ENV="development"; $env:DATABASE_URL="postgres://postgres:postgres@localhost:5524/club"; $env:PII_DATA_KEY="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="; $env:PII_INDEX_KEY="AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="; Get-Content t1494-pre\.env.local-staff | ForEach-Object { $n, $v = $_ -split '=', 2; Set-Item -Path "env:$n" -Value $v.Trim("'") }
9. Start-Process -FilePath pnpm.cmd -WorkingDirectory t1494-pre -ArgumentList '--filter','@zuz/demo','dev' -RedirectStandardOutput t1494-pre\demo-dev.log -RedirectStandardError t1494-pre\demo-dev.err -PassThru | ForEach-Object { $_.Id } | Set-Content t1494-pre\demo-dev.pid
10. Start-Sleep -Seconds 60
11. pnpm --dir t1494-pre --filter @zuz/demo seed
12. docker exec -i t1494-pg psql -U postgres -d club -c "select status, count(*) from ops.approval_request group by status order by status"
13. docker exec -i t1494-pg psql -U postgres -d club -c "select count(*) as legacy_shaped_open from ops.approval_request r where r.status in ('pending','awaiting_second_approval') and (r.requested_by::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' or exists (select 1 from ops.approval_decision d where d.request_id = r.id and d.decided_by::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')) and not exists (select 1 from identity.staff_account a where a.id = r.requested_by)"
14. taskkill /PID (Get-Content t1494-pre\demo-dev.pid) /T /F
15. docker exec -i t1494-pg psql -U postgres -d club -c "insert into ops.approval_request (id, kind, subject, scope, required, requested_by, status, expires_at) values ('0192a000-0000-7000-8000-0000000014a1', 'flag_flip', 't1494:legacy-control', 'platform', 2, '0192a000-0000-8000-8000-0000000014a2', 'awaiting_second_approval', now() + interval '1 day')"
16. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5524/club?sslmode=disable"
17. docker exec -i t1494-pg psql -U postgres -d club -c "select status, count(*) from ops.approval_request group by status order by status"
18. docker exec -i t1494-pg psql -U postgres -d club -c "select id, status, decided_at is not null as decided from ops.approval_request where status = 'expired' order by id"
19. Get-Content -Raw db/migrations/ledger/0057_staff_cutover_expiry.sql | docker exec -i t1494-pg psql -U postgres -d club -v ON_ERROR_STOP=1
20. docker exec -i t1494-pg psql -U postgres -d club -c "select status, count(*) from ops.approval_request group by status order by status"
21. docker rm -f t1494-pg
22. git worktree remove --force t1494-pre
Expected: step 6 applies every migration through 0056; step 12 lists the demo's requests by status (the seeded two-person steps are decided, so most are `approved`; any `pending` or `awaiting_second_approval` row is open); step 13 prints the number of open requests that carry the legacy shape, which is what step 16 must expire from the demo (it may be 0 when the seed left none open: say so, do not force a row); step 15 inserts one open control request of the legacy shape (version 8, variant 10, no staff account) so the migration's positive case is exercised on real Postgres, INSERT 0 1; step 16 applies only `0057_staff_cutover_expiry` with `ok` and Atlas accepts `atlas.sum`; step 17 shows the step 13 count plus 1 more `expired` than step 12, and no other status count changed; step 18 lists those expired ids, each with decided true, and includes 0192a000-0000-7000-8000-0000000014a1; step 19 succeeds (DO) and step 20 equals step 17 (the migration is safe to run again).
Report back: the expired count (step 13's number plus the control row, as read from step 17 against step 12), the outputs of steps 12, 13, 17, 18 and 20 (trimmed), the date, and any difference from the expected. Then steps 21 and 22, and move this request to `handoff/done/` with the `## Result` section.

## Result
PASS, 2026-12-16 (Asia/Jerusalem ~10:55), runner worktree at main 01f5f89f, pre-card worktree t1494-pre at f759ec0c, container t1494-pg (port 5524); container, worktree and the demo dev server (stopped by its PID with taskkill) removed.
- Step 6: pre-card code applied migrations through 0056 (`Migrating to version 0056 (56 migrations in total)`, `ok` for all nine schemas).
- Step 7: the one-liner as written produced an empty .env.local-staff under PowerShell quoting, so the same code ran from a temporary script file in t1494-pre/apps/demo (removed with the worktree); throwaway ES256 keys only.
- Step 11: demo seed ran (exit 0). Step 12: approved 10. Step 13: legacy_shaped_open 0 (the seed left no open request, so no row was forced).
- Step 15: `INSERT 0 1` (control row 0192a000-0000-7000-8000-0000000014a1).
- Step 16 (repo root, main): `Migrating to version 0058 from 0056 (2 migrations in total)`, `-- migrating version 0057`, `-- migrating version 0058`, `ok` for all nine; Atlas accepted atlas.sum. Difference: the request expects 0057 only, main also carries 0058 (the T-1625 repeat), which applied after it.
- Step 17: approved 10, expired 1 (step 12 plus the control row; no other count changed). Step 18: 0192a000-0000-7000-8000-0000000014a1 expired, decided t. Step 19: `DO`. Step 20: equal to step 17 (safe to run again).
- Steps 21 and 22 done.
