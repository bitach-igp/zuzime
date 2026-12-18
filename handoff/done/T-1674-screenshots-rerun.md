Task: T-1674 · Branch: claude/t-1674-screenshots-win32-spawn · Needs: browser · Base: b557e0b7c1504ec9135ee82e287133420da5a6fd
Why: The T-1673 desktop run (`handoff/done/T-1673-recordings-rerun5.md`) passed steps 1 to 5 and failed step 6, `node tools/screenshots/record.mjs --only admin-console`, with `Error: spawn pnpm ENOENT` while the stack started the admin console: on Windows `pnpm` is a `.cmd` shim and node cannot spawn it without a shell, so no screenshot was taken and step 7 did not run. T-1674 starts the shim through the shell on Windows (only `pnpm` and `npx`, with fixed arguments) and stops a child's whole tree with `taskkill /T /F`; Linux and macOS are unchanged. Steps 1 to 5 of the T-1673 request passed and are not repeated. Only a Windows desktop with a browser can run this. This request completes T-1673's step 6 and step 7.
Steps (from repo root, PowerShell on Windows unless stated; each step is one command, run them in order, and a step that fails stops the run; they run on this branch's head and need no earlier tree):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. node tools/screenshots/record.mjs --only admin-console
4. node --test tools/screenshots/manifest.test.mjs tools/screenshots/lib.test.mjs
Expected: ports 3000, 3100, 3200, 4010, 4099 and 8081 are free before step 3. Step 2 leaves `packages/tokens/dist` (a fresh runner worktree has none). Step 3 starts the stack without `spawn pnpm ENOENT`, takes `T-0919-console-home.png` into `handoff/done/` and ends with the line `Re-took 1 images into <the output directory>.` (the T-1673 request quoted a line the script does not print), and afterwards none of the ports above is still listening (the `taskkill` stop left no `node` or `next` process behind). Step 4 passes. No step asks for a password, a payment, a deploy or a write outside the repo.
Report back: for the first failing step, the failing line and the error trimmed (no ids, no tokens); the tail of step 3 (trimmed), the new `handoff/done/T-0919-console-home.png`, whether any of the ports above was still in use after step 3, the tail of step 4 (trimmed), the date, and any difference from the expected.

## Result
Run 2026-12-18 (Asia/Jerusalem) on branch head 263e7d9c, desktop runner worktree. **PASS: steps 1-4 all pass, no difference from the expected.**
- Steps 1-2 pass (install, tokens build; `packages/tokens/dist` present).
- Ports 3000, 3100, 3200, 4010, 4099, 8081 free before step 3 and none listening after it.
- Step 3 (`node tools/screenshots/record.mjs --only admin-console`) exit 0, no `spawn pnpm ENOENT`. Tail: `Stack is up; its logs are in ...`, `took T-0919-console-home.png (2400x1600 px, Abe Admin ..., en, light)`, `Re-took 1 images into ...\handoff\done.` Only note: node prints `DEP0190` (args to a child with `shell: true` are concatenated, not escaped); a warning, expected for the shimmed `pnpm` spawn.
- Step 4 (`node --test tools/screenshots/manifest.test.mjs tools/screenshots/lib.test.mjs`): tests 8, pass 8, fail 0.
- The new `handoff/done/T-0919-console-home.png` (135184 bytes) was taken in the runner worktree and not pushed from here; it stays on the desktop.
- This PASS closes T-1673's owed step 6 and 7 as well.
