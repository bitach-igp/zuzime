Task: T-1689 · Branch: claude/t-1689-stack-win32 · Needs: browser
Why: T-1689 fixes four Windows faults of the screenshots stack that a Linux session cannot run: `node tools/screenshots/stack.mjs` started nothing (the "run directly" check compared the module URL with a POSIX-style path), a child's `error` event was not handled, and node printed `DEP0190` for the shell spawn (T-1674's desktop run saw it). The fixes are tested on Linux only as the argument lists and the URL forms they build; this request runs them on the real Windows paths. Only a Windows desktop with a browser can run it.
Steps (from repo root, PowerShell on Windows unless stated; each step is one command, run them in order, and a step that fails stops the run; they run on this branch's head and need no earlier tree):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. node --test tools/screenshots/spawn-spec.test.mjs tools/screenshots/manifest.test.mjs tools/screenshots/lib.test.mjs
4. node tools/screenshots/record.mjs --only admin-console
Expected: ports 3000, 3100, 3200, 4010, 4099 and 8081 are free before step 4. Step 2 leaves `packages/tokens/dist` (a fresh runner worktree has none). Step 3 passes with no failed test, and its test named `on this machine a test file started by node --test is "run directly" under its own real argv[1]` is passed, not skipped (that one runs the new check on this machine's real Windows path). Step 4 starts the stack, takes `T-0919-console-home.png` into `handoff/done/`, ends with the line `Re-took 1 images into <the output directory>.`, prints no line containing `DEP0190`, and afterwards none of the ports above is still listening. No step asks for a password, a payment, a deploy or a write outside the repo.
Report back: for the first failing step the failing line and the error trimmed (no ids, no tokens); the tail of step 3 (trimmed) with the pass and skip counts; whether `DEP0190` appears anywhere in step 4's output; whether any of the ports above was still in use after step 4; the date; any difference from the expected.

## Result
PASS, all 4 steps, 2026-12-18 (Windows desktop, runner worktree at head 60829c61, ports 3000/3100/3200/4010/4099/8081 free before).
- Steps 1-2: install --frozen-lockfile and tokens build exit 0.
- Step 3: tests 34, pass 33, fail 0, skipped 1. The named test `on this machine a test file started by node --test is "run directly" under its own real argv[1]` PASSED (not skipped). The one skip is `a child that sits in a directory with a space starts through the shell form` (reason: "pnpm is not on this PATH" in that test process).
- Step 4: exit 0; `Stack is up`; took T-0919-console-home.png (2400x1600); ended with `Re-took 1 images into ...\handoff\done.`; no DEP0190 line; no listed port still listening afterwards.
- Difference from expected: none, except the one skipped space-directory test noted above. The re-taken PNG was left in the runner worktree and not pushed.
