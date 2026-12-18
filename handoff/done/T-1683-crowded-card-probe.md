Task: T-1683 · Branch: claude/t-1683 · Needs: secrets
Base: fec8ec9fd89d27dbf0f81dd41bd9a79619e136a2
Why: T-1147 waits on facts no document gives (what a per-diem digital card holds, how freeze and unfreeze read back, whether a report-lost makes Crowded issue a replacement card, whether any provisioning sub-route exists). They come from the Crowded SANDBOX, with the sandbox credentials the person running this already has set for their own shell; an agent session never contacts the vendor. The script writes at most one contact, one per-diem account with a digital card, one freeze, one unfreeze and, with `--lost`, one report-lost on its own card; nothing is deleted, no money moves. The request asks for no password and no payment. If the checker will not run a credential step (as for T-1651), it writes `## Blocked` and the owner runs the same steps and pastes the output.
Steps (from repo root, PowerShell on Windows; run them in order; step 7 only when step 6 printed a live card):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. node --test tools/crowded-card-probe.test.mjs
4. node tools/crowded-card-probe.mjs --check
5. $env:CROWDED_CARD_PROBE = '1'
6. node tools/crowded-card-probe.mjs
7. node tools/crowded-card-probe.mjs --lost
8. Remove-Item Env:CROWDED_CARD_PROBE
9. git status --short
Environment variables the PC must already hold (names only; never print or commit a value): `CROWDED_SANDBOX_TOKEN`, `CROWDED_SANDBOX_CHAPTER_ID` (a chapter whose bank link is live). Open a new PowerShell after setting user-scope variables (the cause of T-1651's first 403). `CROWDED_BASE_URL` must be unset or the sandbox host: the script refuses any other value before it sends a request. Step 5 turns the gate on for this shell only and step 8 removes it. Step 7 reports the probe's own card lost, which cannot be undone: run it only when step 6 printed `card: Active` or `card: Frozen` under step 2, and only once.
Expected: step 3 passes (a stub fetch, no network). Step 4 prints `set` for both names, `gate: off` and `base URL: sandbox ok`, and no value. Step 6 prints the seven step lines and the summary between `--- card probe summary ---` and `--- end ---` (a `fail` line with a `diagnosis:` line is a result too, for example `bank link not usable (UnitError wrapping 401)`; steps that need the card then read `skipped (no card)`). Step 7 prints the report-lost status and up to six `replacement=` reads. Step 9 prints nothing (the script writes no file).
Report back: the date, then the summary blocks of steps 6 and 7 pasted unchanged, and step 4's output. If any line nevertheless holds an id, a number of 4 or more digits, an amount or vendor text, replace it with `<redacted>` before committing and say so. If step 6 says a card was left `Frozen`, say so first. Any step that cannot run safely: write `## Blocked` with the reason instead.

## Blocked
Date: 2026-12-18 (desktop checker, hourly run). Not run. Steps 4 to 7 read the Crowded sandbox token and chapter id from the PC's environment and call the vendor, which the checker's hard limits forbid (credentials, vendor contact). Same decision as T-1651. Steps 1 to 3 (install, tokens build, stub-fetch test) were not run separately either, since the request is one run. The owner runs the same steps in a new PowerShell with `pnpm.cmd`, with `CROWDED_SANDBOX_TOKEN` and `CROWDED_SANDBOX_CHAPTER_ID` set, then pastes step 4 and the step 6 and 7 summary blocks (redacted as the request says) into this file.
