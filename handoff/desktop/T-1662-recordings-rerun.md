Task: T-1662 · Branch: claude/t-1662 · Needs: browser · Base: cb2db63251b76c48b155699127f229dc8dbd6b4c
Why: The T-1657 desktop run (PR #1122, step 4) ended `No tests found`: Playwright's Babel refused the `declare creditWallet` class field in `packages/ports/src/funding.simulator.ts`. T-1662 removes that field, so the recordings are run again; only a desktop with a browser can run them. This request supersedes T-1657's (e).
Steps (from repo root, PowerShell on Windows unless stated; each step is one command, run them in order, and a step that fails stops the run; they run on this branch's head and need no earlier tree):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. pnpm --filter @zuz/demo exec playwright install chromium
4. pnpm --filter @zuz/demo record --grep "REC-0[1-5]"
5. pnpm --filter @zuz/demo record --grep "REC-1[0-8]"
6. node tools/screenshots/record.mjs --only admin-console
7. node --test tools/screenshots/manifest.test.mjs tools/screenshots/lib.test.mjs
Expected: ports 3000, 3100, 3200, 4010, 4099 and 8081 are free before steps 4 to 6. Step 2 leaves `packages/tokens/dist` (a fresh runner worktree has none). Steps 4 and 5 end with every selected recording passing (REC-01 to REC-05 and REC-10 to REC-18), no step prints a 401 from `/admin/*`, and no step prints `'declare' fields must first be transformed` or `No tests found`. Step 6 takes `T-0919-console-home.png` into `handoff/done/` and ends "every recorded entry was taken". Step 7 passes. No step asks for a password, a payment, a deploy or a write outside the repo.
Report back: the pass/fail line of each recording from steps 4 and 5, the tails of steps 6 and 7 (trimmed), the new `handoff/done/T-0919-console-home.png`, the date, and any difference from the expected (name any `/admin/*` status that is not 2xx, with the route and the problem code, never a token).
