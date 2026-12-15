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
