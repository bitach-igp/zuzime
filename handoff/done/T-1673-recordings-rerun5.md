Task: T-1673 · Branch: claude/t-1673-recordings-staff-console-clock · Needs: browser · Base: 1573aad2cf1197fe83788e3d43e0731930a48005
Why: The T-1671 desktop run (PR #1159, step 5) passed REC-10 to REC-13 and failed REC-14 at `apps/demo/src/record/rec-13-14.spec.ts:141` and REC-15 at `apps/demo/src/record/rec-15-18.spec.ts:26`, both `page.waitForURL` TimeoutError 60000 ms; REC-16 to REC-18 did not run. Both lines are the `openRecording` call: once REC-13 has moved the shared clock a day, the admin console's staff sign-in (signed at real time, checked by the API at the shared clock) is refused, so the staff browser cannot be had. T-1673 signs that browser in only while the clock has not been moved; a later recording reads the booked result through the staff API, as it already does after a move. Only a desktop with a browser can run the recordings. This request supersedes T-1671's.
Steps (from repo root, PowerShell on Windows unless stated; each step is one command, run them in order, and a step that fails stops the run; they run on this branch's head and need no earlier tree):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. pnpm --filter @zuz/demo exec playwright install chromium
4. pnpm --filter @zuz/demo record --grep "REC-0[1-5]"
5. pnpm --filter @zuz/demo record --grep "REC-1[0-8]"
6. node tools/screenshots/record.mjs --only admin-console
7. node --test tools/screenshots/manifest.test.mjs tools/screenshots/lib.test.mjs
Expected: ports 3000, 3100, 3200, 4010, 4099 and 8081 are free before steps 4 to 6. Step 2 leaves `packages/tokens/dist` (a fresh runner worktree has none). Steps 4 and 5 end with every selected recording passing (REC-01 to REC-05 and REC-10 to REC-18), no step prints a 401 from `/admin/*`, and no step prints `'declare' fields must first be transformed` or `No tests found`. No step's log shows `AdminDataError` or `Needs one of`. No recording fails in `signInMember`, on `screen-profile-onboarding` or with `Home did not show`, none times out on `screen-pay-who`, none fails on a balance assert, and none times out in `staffConsole` or at its `openRecording` call. REC-13 to REC-18 pass, REC-14 and REC-15 included. Step 6 takes `T-0919-console-home.png` into `handoff/done/` and ends "every recorded entry was taken". Step 7 passes. No step asks for a password, a payment, a deploy or a write outside the repo.
Report back: the pass/fail line of each recording from steps 4 and 5 (REC-13 to REC-18 named) and, for the first failing step, the first failing recording with its failing line and error trimmed (no ids, no tokens), the `first-run:` lines the recordings print, the tails of steps 6 and 7 (trimmed), the new `handoff/done/T-0919-console-home.png`, the date, and any difference from the expected (name any `/admin/*` status that is not 2xx, with the route and the problem code, never a token). If a recording stops on a member-app screen the recordings do not answer, name the recording, the persona and the screen's test id.

## Result
Run 2026-12-17 (Asia/Jerusalem) on main 5ae4b62e, desktop runner worktree. **Partial: steps 1-5 PASS, step 6 FAIL (environment), step 7 not run.**
- Steps 1-3 pass.
- Step 4: 5 passed (3.2m): REC-01, REC-03, REC-04, REC-05, REC-02 all ok. `first-run: intent skipped`.
- Step 5: 9 passed (4.6m): REC-10, 11, 12, 13, 14, 15, 16, 17, 18 all ok (REC-14 and REC-15 included).
- No 401 from /admin/*, no AdminDataError, no `Needs one of`, no `declare` or `No tests found` lines.
- Step 6 (`node tools/screenshots/record.mjs --only admin-console`): `Error: spawn pnpm ENOENT` when starting the member app (`pnpm exec next dev -p 3100`). On Windows, node's spawn cannot run the pnpm shim without a shell. No screenshot taken; `T-0919-console-home.png` not produced. Step 7 not run (a failing step stops the run).
- Needs a fix card: the screenshots tool should spawn pnpm with `shell: true` (or `pnpm.cmd`) on win32.
