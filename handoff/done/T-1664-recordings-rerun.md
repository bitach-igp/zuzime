Task: T-1664 · Branch: claude/t-1664 · Needs: browser · Base: 622ad5dd01708c739c42e540f60e1ae36737dd8d
Why: The T-1662 desktop run (PR #1134, step 4) failed: REC-01 timed out in `signInMember` because the member app showed "What do you want to do today?" (T-1113) instead of Home, and the admin console home raised `AdminDataError: Needs one of: finance, compliance, admin` for the support persona. T-1664 skips the intent screen in the recordings and makes the console home read alerts and complaints only for the roles that may see them, so the recordings are run again; only a desktop with a browser can run them. This request supersedes T-1662's (d).
Steps (from repo root, PowerShell on Windows unless stated; each step is one command, run them in order, and a step that fails stops the run; they run on this branch's head and need no earlier tree):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. pnpm --filter @zuz/demo exec playwright install chromium
4. pnpm --filter @zuz/demo record --grep "REC-0[1-5]"
5. pnpm --filter @zuz/demo record --grep "REC-1[0-8]"
6. node tools/screenshots/record.mjs --only admin-console
7. node --test tools/screenshots/manifest.test.mjs tools/screenshots/lib.test.mjs
Expected: ports 3000, 3100, 3200, 4010, 4099 and 8081 are free before steps 4 to 6. Step 2 leaves `packages/tokens/dist` (a fresh runner worktree has none). Steps 4 and 5 end with every selected recording passing (REC-01 to REC-05 and REC-10 to REC-18), no step prints a 401 from `/admin/*`, and no step prints `'declare' fields must first be transformed` or `No tests found`. No step's log shows `AdminDataError` or `Needs one of`. No recording fails in `signInMember` or with `Home did not show`. Step 6 takes `T-0919-console-home.png` into `handoff/done/` and ends "every recorded entry was taken". Step 7 passes. No step asks for a password, a payment, a deploy or a write outside the repo.
Report back: the pass/fail line of each recording from steps 4 and 5, the `first-run:` lines the recordings print (which persona skipped the intent screen), the tails of steps 6 and 7 (trimmed), the new `handoff/done/T-0919-console-home.png`, the date, and any difference from the expected (name any `/admin/*` status that is not 2xx, with the route and the problem code, never a token). If any recording stops on `screen-profile-onboarding`, name the recording and the persona.

## Result
FAIL at step 4 (steps 1-3 passed). Run 2026-12-17 ~11:05 Asia/Jerusalem, runner worktree on main c9824cc3 (includes T-1664 #1142). Steps 5-7 not run (a failing step stops the run).
- Step 4 (`--grep "REC-0[1-5]"`): 3 passed, 1 failed, 1 did not run. REC-01 load by card PASS (25.6s), REC-03 load into the other purse PASS (19.4s), REC-04 auto-reload PASS (21.1s), REC-05 P2P send FAIL, REC-02 ACH load did not run (serial, after the failure).
- `first-run:` lines printed: `first-run: intent skipped` three times (REC-01, REC-03, REC-04, persona dana). The T-1662 blockers are gone: no `signInMember` timeout, no `Home did not show`, no `/admin/*` 401, no `AdminDataError` or `Needs one of`, no `declare` or `No tests found`.
- REC-05 (persona dana) stops on `screen-profile-onboarding`: `Error: The member app asks for the recipient profile (screen-profile-onboarding); the recordings do not answer it`, thrown at `apps/demo/src/record/first-run.ts:46` from `passFirstRun`, called by `signInMember` (`flows.ts:301`) at `rec-01-05.spec.ts:146`. Dana's earlier recordings (REC-01/03/04) got past the first-run screens, so the profile screen appears on a later sign-in in the same run (state left by the earlier recordings, or by the P2P flow); needs a look by the card author.
- Needs a fix card: the recordings must answer or avoid `screen-profile-onboarding` (REC-05, persona dana), then steps 4-7 re-run.
- No code changed; no `T-0919-console-home.png` produced. Logs (PC only): C:\dev\bitach\IGP\06-ops\t1664.
