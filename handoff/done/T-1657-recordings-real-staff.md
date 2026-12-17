Task: T-1657 · Branch: claude/t-1657 · Needs: browser
Why: The recordings and the screenshot script now call the admin API as real staff (each persona signs in with its seeded passkey at the API's clock; guarded calls step up) and `record.mjs` takes Playwright from apps/demo. Only a desktop with a browser can run them. This request supersedes T-1492's (e), whose run failed on `401 UNAUTHENTICATED` from `/admin/*` and on `Cannot find module 'playwright'`.
Steps (from repo root, PowerShell on Windows unless stated; each step is one command, run them in order, and a step that fails stops the run):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. pnpm --filter @zuz/demo exec playwright install chromium
4. pnpm --filter @zuz/demo record --grep "REC-0[1-5]"
5. pnpm --filter @zuz/demo record --grep "REC-1[0-8]"
6. node tools/screenshots/record.mjs --only admin-console
7. node --test tools/screenshots/manifest.test.mjs tools/screenshots/lib.test.mjs
Expected: ports 3000, 3100, 3200, 4010, 4099 and 8081 are free before steps 4 to 6. Step 2 leaves `packages/tokens/dist` (a fresh runner worktree has none, and the console fails on `@zuz/tokens/css` without it). Steps 4 and 5 end with every selected recording passing (REC-01 to REC-05 and REC-10 to REC-18), and no step prints a 401 from `/admin/*`. Step 6 takes `T-0919-console-home.png` into `handoff/done/` and ends "every recorded entry was taken". Step 7 passes. No step asks for a password, a payment, a deploy or a write outside the repo.
Report back: the pass/fail line of each recording from steps 4 and 5, the tails of steps 6 and 7 (trimmed), the new `handoff/done/T-0919-console-home.png`, the date, and any difference from the expected (name any `/admin/*` status that is not 2xx, with the route and the problem code, never a token).

## Result
FAIL at step 4 (steps 5 to 7 not run; a failing step stops the run). 2026-12-16, runner worktree at main 669c0ee2.
- Steps 1 to 3: pass (install frozen, tokens built, Playwright chromium present).
- Step 4 `pnpm --filter @zuz/demo record --grep "REC-0[1-5]"`: exit 1, `Error: No tests found`. Playwright's loader (Babel) throws on `packages/ports/src/funding.simulator.ts` line 57: `SyntaxError: TypeScript 'declare' fields must first be transformed by @babel/plugin-transform-typescript` (the `declare creditWallet?: ...` class field). The demo web server itself started and logged `listening` (api 3000, panel 4010), so the earlier `Cannot find module 'playwright'` and 401 problems did not reappear; no `/admin/*` status was reached.
- Nothing changed in code. Needs a card: make `funding.simulator.ts` loadable by Playwright's Babel transform (for example replace the `declare` field with a typed assignment in the constructor, or load the demo through tsx), then re-run this request.
