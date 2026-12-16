Task: T-1492 · Branch: claude/t-1492 · Needs: browser
Why: The demo's Playwright admin flows (the recordings' Customer 360 and admin-page panes, REC-01 to REC-05 and REC-13 and REC-14) and the screenshot script's admin scenario now sign staff in on the console's development sign-in page with a persona passkey instead of the deleted simulator identity provider. That path needs a real Chromium driving `next dev`, which the cloud session does not run
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/demo exec playwright install chromium
3. pnpm --filter @zuz/demo record --grep "REC-0[1-5]"
4. pnpm --filter @zuz/demo record --grep "REC-1[34]"
5. node tools/screenshots/record.mjs --only admin-console
6. node --test tools/screenshots/manifest.test.mjs
Expected: ports 3000, 3100, 3200, 4010, 4099 and 8081 are free before steps 3 to 5. Steps 3 and 4 end with every selected test passing (REC-01 to REC-05, REC-13, REC-14): each one's staff browser reaches the console past `/auth/sign-in` by clicking the `persona-staff-support-1` button, and Customer 360 and the admin pages render with the amounts the spec asserts. Step 5 takes `T-0919-console-home.png` (the Today page signed in as Abe Admin, `persona-staff-admin-2`) into `handoff/done/`, and ends "every recorded entry was taken". Step 6 passes. Nothing in steps 3 to 5 prints a sign-in with "Identity Center" or a request to `/oidc`; the console log shows no `ConfigError`
Report back: the pass/fail line of every test from steps 3 and 4 and the tail of steps 5 and 6 (trimmed), the new `handoff/done/T-0919-console-home.png`, the date, and any difference from the expected. A sign-in that stays on `/auth/sign-in` is reported with the page's alert text and the browser console, not retried by changing code

## Result
FAIL, 2026-12-16 (Asia/Jerusalem ~11:00), runner worktree at main 01f5f89f. Nothing signed in on the console's `/auth/sign-in`: the recordings stop earlier, on the staff API call that every flow makes first. No code was changed; a new request is needed once the harness is fixed.
- Step 1: ok. Step 2: chromium already installed (no download). Ports 3000, 3100, 3200, 4010, 4099 and 8081 were free.
- Before the run, `packages/tokens/dist` did not exist in the runner worktree, so the console's `next dev` failed with `Module not found: Can't resolve '@zuz/tokens/css'` (apps/console/app/layout.tsx:5) and Playwright's webServer timed out after 240 s. `pnpm --filter @zuz/tokens build` (generated, git-ignored output only) fixed that; a card that needs it should list it as a step.
- Step 3 (`REC-0[1-5]`): `x REC-01 load by card (17.2s)`, the other four did not run. Error: `GET /admin/customers?q=%2B15555550101 answered 401: {"code":"UNAUTHENTICATED","detail":"Invalid or expired staff token"}` at apps/demo/src/record/flows.ts:433 (`staffApi`, called by `partyByPhone`). The console log also shows `AdminDataError: Needs one of: finance, compliance, admin`.
- Step 4 (`REC-1[34]`): `x REC-13 institution withdrawal to its own account (5.7s)`, REC-14 did not run. Same 401 on `GET /admin/institutions`.
- Cause, read from the code (not changed): `staffApi` in apps/demo/src/record/flows.ts signs `sub: 'staff-support-1'` and `sid: 'record:staff-support-1'`; `StaffTokenVerifier.verify` in apps/api/src/admin/staff-token.ts now refuses any token whose `sub` and `sid` are not UUID-shaped and whose `sid` is not an active `identity.staff_session` row of that `sub`, so every staffApi call answers 401.
- Step 5 (`node tools/screenshots/record.mjs --only admin-console`): `Error: Cannot find module 'playwright'` (required from tools/screenshots/record.mjs:25; playwright is installed under apps/demo only), so no screenshot was taken; `handoff/done/T-0919-console-home.png` is unchanged.
- Step 6 (`node --test tools/screenshots/manifest.test.mjs`): pass 5, fail 0.
- Not seen anywhere in the output of steps 3 and 4: "Identity Center", `/oidc`, `ConfigError`.
- Needs: a harness fix so `staffApi` obtains a real staff session (or a UUID subject with a live session row), and `tools/screenshots/record.mjs` resolving `playwright` from the repo root or being run through apps/demo.
