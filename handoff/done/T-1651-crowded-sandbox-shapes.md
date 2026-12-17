Task: T-1651 · Branch: claude/t-1651-live-sandbox-handoff · Needs: secrets
Why: T-1448's K2 (a book move lists as two rows that share one `transactionId`) and the new opt-in ACH shape block (`Crowded ACH shape sandbox`, `packages/adapters/src/sandbox.contract.test.ts`) call the Crowded SANDBOX with the sandbox token, which only the PC's environment holds; an agent session never contacts the vendor. The moves are sandbox money, nothing real: (a) one 1-cent book move to a made-up wallet, (b) one 1-dollar ACH (the adapter's minimum is 100 cents) to a saved sandbox recipient and its cancel. The request asks for no password and no payment, and it writes no file.
Steps (from repo root, PowerShell on Windows; run them in order; a failure of step 1, 2 or 3 stops the run, but steps 4 and 5 are each run even if the other fails, because a failing K2 is itself the fact to record):
1. pnpm install --frozen-lockfile
2. foreach ($n in 'SANDBOX_CONTRACTS','CROWDED_SANDBOX_TOKEN','CROWDED_SANDBOX_CHAPTER_ID') { if (-not [Environment]::GetEnvironmentVariable($n)) { throw "$n is not set" } }; if ($env:SANDBOX_CONTRACTS -ne '1') { throw 'SANDBOX_CONTRACTS must be 1' }; if ($env:CROWDED_BASE_URL -and $env:CROWDED_BASE_URL -ne 'https://sandbox-api.crowdedfinance.com/api/v1') { throw 'CROWDED_BASE_URL must be unset or the sandbox host' }
3. Remove-Item Env:CROWDED_SANDBOX_ACH_PROBE -ErrorAction SilentlyContinue; pnpm --filter @zuz/adapters exec vitest run src/sandbox.contract.test.ts -t "Crowded ACH shape sandbox" --reporter=verbose
4. $env:CROWDED_SANDBOX_BOOK_MOVE = "1"; try { pnpm --filter @zuz/adapters exec vitest run src/sandbox.contract.test.ts -t "Crowded book move sandbox" --reporter=verbose } finally { Remove-Item Env:CROWDED_SANDBOX_BOOK_MOVE -ErrorAction SilentlyContinue }
5. $env:CROWDED_SANDBOX_ACH_PROBE = "1"; try { pnpm --filter @zuz/adapters exec vitest run src/sandbox.contract.test.ts -t "Crowded ACH shape sandbox" --reporter=verbose } finally { Remove-Item Env:CROWDED_SANDBOX_ACH_PROBE -ErrorAction SilentlyContinue }
6. git status --short
Environment variables the PC must already hold (names only; never print or commit a value): `SANDBOX_CONTRACTS` (set to `1`), `CROWDED_SANDBOX_TOKEN`, `CROWDED_SANDBOX_CHAPTER_ID` (the platform chapter, the one the mirror and K2 blocks use). `CROWDED_BASE_URL` must be unset (or the sandbox host): both blocks refuse any other host before they send anything. Steps 4 and 5 set `CROWDED_SANDBOX_BOOK_MOVE` and `CROWDED_SANDBOX_ACH_PROBE` for their own command only.
Expected: step 2 prints nothing. Step 3 shows the block skipped (its flag is unset), so it sends nothing. Step 4 passes: K2 found the chapter feed listing the book move as two rows, a Debit and a Credit, with one shared `transactionId` and our reference text on both (the block asserts all of that, so a pass says it). Step 5 passes and prints the safe fields under `crowded ach shape sandbox:`: the counterparty line, `ach originated: status=...`, the rows each feed listed before the cancel, the `cancel:` line (or `cancel: refused <HTTP status> <code>` when the API does not allow it) and the rows each feed listed after it. A step 5 failure line `failed at "<step>": ...` is a result too (when its step is `find a counterparty`, the line ends `nothing was sent`). Step 6 prints nothing (neither block writes a file).
Report back: the date of the run; then trimmed output that carries no id and no amount. Step 3: the skip line. Step 4: pass or fail; on a fail, the failure message and the `the last rows seen` list with each `transactionId` value replaced by `<id>` before committing (the K2 failure text prints those values, with each row's direction and whether it carries our reference; no vendor text). Step 5: pass or fail and every line from `crowded ach shape sandbox:` to the last row line, unchanged (the block prints no id, amount, fee, balance or vendor text by construction; if a line nevertheless holds one, replace it with `<id>` or `<amount>`). Step 6: its output. If step 5's output says `an ACH may be outstanding` (a failure after the send, or an unknown outcome of the send itself, which the block never retries), say so first in the result, with the failure line, and cancel the ACH in the Crowded app (it is sandbox money); the block cancels by itself whenever the ACH exists, so that line means the cancel did not go through or the send's outcome is unknown. Any step that cannot run safely: write `## Result
Run 2, 2026-12-17 ~14:00 Asia/Jerusalem, same checkout (675226ee), after Zvi corrected CROWDED_SANDBOX_CHAPTER_ID. Auth now works (the first run's 403 / provider unavailable came from the wrong chapter id). Still FAIL, still nothing sent: no ACH is outstanding and no book move was made.
- Step 4: FAIL. `FundingAccountError: The funding provider refused the member details` (`VALIDATION_FAILED`) from `CrowdedMemberAccounts.ensureAccount` at src/sandbox.contract.test.ts:294, before K2's assertions. The sandbox rejects the made-up member details the test sends; K2 is still unverified.
- Step 5: FAIL.
```
crowded ach shape sandbox:
counterparty: recipients listed=2 usable (quote answered, not an internal account)=one
Crowded ACH shape probe failed at "read the baseline": NOT_APPROVED; nothing was sent
```
  The counterparty step passed; the baseline feed read was answered NOT_APPROVED, so this token/account is not approved for that read in the sandbox.
- Step 6: no output (clean tree).
Next: a fix or sandbox-approval card (member details for step 4; feed-read approval for step 5), then re-run.

### Run 1 (same day, ~13:45), wrong chapter id
Run 2026-12-17 ~13:45 Asia/Jerusalem by Zvi's request, main checkout at 675226ee, PowerShell with pnpm.cmd. FAIL: the Crowded sandbox refused the credentials at steps 4 and 5. Nothing was sent, so no ACH is outstanding and no book move was made.
- Step 1: pnpm install --frozen-lockfile done.
- Step 2: prints nothing (three variables set, SANDBOX_CONTRACTS=1, CROWDED_BASE_URL unset).
- Step 3: skip line, `Tests  15 skipped (15)`; ACH block skipped, nothing sent.
- Step 4: FAIL, 1 failed | 14 skipped. `FundingAccountError: The funding provider is not available` (`PROVIDER_UNAVAILABLE`) raised by `CrowdedMemberAccounts.ensureAccount` at src/sandbox.contract.test.ts:294, before the K2 assertion. K2 was not reached, so the two-row shape is still unverified.
- Step 5: FAIL.
```
crowded ach shape sandbox:
Crowded ACH shape probe failed at "find a counterparty": HTTP 403; nothing was sent
```
- Step 6: no output (clean tree).
Reading: both calls are the first vendor requests and both are refused (403 / provider unavailable), which points at the token or chapter id (wrong, expired, wrong chapter) or the sandbox account, not at the code. Re-run steps 4 and 5 once the sandbox token and chapter id are confirmed.

### Earlier checker note (superseded)` with the reason instead.

## Blocked
Not run, 2026-12-17 ~03:10 Asia/Jerusalem. Steps 4 and 5 originate sandbox money movements at a vendor (a 1-cent book move and a 1-dollar ACH plus its cancel) with a credential the PC holds. The checker's hard limits forbid moving money and using credentials, whatever the amount or environment, so Zvi runs this himself: from the repo root in PowerShell, steps 1 to 6 as written, with the three environment variables the request names already set (use pnpm.cmd if the execution policy blocks pnpm.ps1), then commits the report as the request describes.

### Rerun of the ACH probe (step 5 only), 2026-12-17 ~14:05 Asia/Jerusalem, at Zvi's request
Main checkout on main 52064569. The earlier 403 / PROVIDER_UNAVAILABLE came from the shell not seeing the user-scope variables; with the `SANDBOX_*` / `CROWDED_*` user variables loaded into the process (values not printed) the probe PASSED: `Tests 1 passed | 14 skipped`, 34 s.
```
counterparty: recipients listed=2 usable (quote answered, not an internal account)=one
ach originated: status=sent
before cancel chapter feed: new rows=1
before cancel chapter feed row: type=bookTransaction direction=Debit transactionId=no counterparty=no addenda=no firstSeenAtSecond=1
before cancel account feed: new rows=1
before cancel account feed row: type=bookTransaction direction=Debit transactionId=no counterparty=no addenda=no firstSeenAtSecond=1
cancel: refused HTTP 400
after cancel chapter feed: new rows=0
after cancel account feed: new rows=0
```
- One $1 sandbox ACH was sent and the cancel was refused (HTTP 400), so it may still be outstanding in the sandbox.
- Shape facts: one Debit `bookTransaction` row per feed within 1 second; no `transactionId`, no `counterparty`, our addenda text not in the row; no new rows after the cancel.
- Step 4 (K2, two-row book move) not rerun. Log (PC only): C:\dev\bitach\IGP\06-ops\t1651-probe-live.log.

### Rerun of step 4 (K2 book move), 2026-12-17 ~14:15 Asia/Jerusalem, at Zvi's request
Same setup as the ACH rerun (main 52064569, user-scope variables loaded). FAIL, `1 failed | 14 skipped`, 0.7 s: `FundingAccountError: The funding provider refused the member details` (`VALIDATION_FAILED`) from `CrowdedMemberAccounts.ensureAccount` (src/sandbox.contract.test.ts:294, member-accounts.ts:122), before any move. Nothing was sent. So the vendor now answers (no 403), but the sandbox refuses the test's member contact details; the K2 two-row shape is still unverified. Needs a look at the contact payload the test builds (a code or sandbox-data question, not a credential one). Log (PC only): C:\dev\bitach\IGP\06-ops\t1651-k2-live.log.

### Diagnosis of the step 4 failure, 2026-12-17 ~14:35 Asia/Jerusalem
- Cause 1 (fixed on branch `fix/sandbox-contract-emails`, 7bc4b152): the Crowded sandbox now answers 400 `"data[0].email" must be a valid email` for the test's `@example.test` addresses; `@example.com` is accepted (201). The block "Crowded member accounts sandbox" failed 3 of 3 the same way. The fix swaps the five `@example.test` strings in `packages/adapters/src/sandbox.contract.test.ts` for `@example.com`. One throwaway contact (`probe-...@example.com`) was left in the sandbox chapter by the probe.
- With the fix, K2 gets past `ensureAccount` (contact and wallet created) and fails next: `MirrorError NOT_FOUND: The chapter has no open checking account` from `CrowdedMirror.checking` (src/crowded/mirror.ts:94, `checkingAccountId` in book.ts:152), at sandbox.contract.test.ts:300. A direct `GET /chapters/{id}/accounts` shows 1 `checking`/`Open` and 4 `wallet`/`Open`, and the ACH probe's `bank.account()` found the checking account, so the book.ts lookup misses it. Not yet diagnosed (looks like a code or paging question in `checkingAccountId`/`client.list`). K2 shape still unverified.
- The member accounts block also hit the default 5000 ms vitest timeout on the fixed branch (a slow contact + account create); that block may need a longer timeout.
- Logs (PC only): 06-ops\t1651-k2-fixed.log, probe-contact.mjs, probe-accounts.mjs.

### K2 result with both fixes, 2026-12-17 ~14:50 Asia/Jerusalem
- Cause 2 found: the sandbox accounts list answers `data: { data: [...], meta }` (contacts answer a plain `data: [...]`); `CrowdedClient.list` only read a top-level array, so `checkingAccountId` saw no accounts. Fix: branch `fix/crowded-list-nested-envelope` (8d22b674), with a unit test; adapters crowded tests (546), tsc and eslint pass.
- K2 on that branch merged with `fix/sandbox-contract-emails` (runner worktree only): the block now runs to its real assertion and FAILS there, 17.9 s: `The rows of a book move share one bank transaction id; the last rows seen: [{"direction":"Debit","hasReference":false},{"direction":"Credit","hasReference":false}]`. So the sandbox lists the book move as two rows, one Debit and one Credit, but the rows do not share a bank transaction id and neither carries our reference in its title. Per the test's own comment, the link rule is revisited and the fake is changed to match the sandbox. One more cent moved from checking into a throwaway sandbox wallet. Log (PC only): 06-ops\t1651-k2-fixed2.log.

### K2 on main 797c5baa (both fixes merged: #1145, #1148), 2026-12-17 ~16:05 Asia/Jerusalem
Same result, confirmed on main: the block runs to its assertion and FAILS in 17.9 s with `The rows of a book move share one bank transaction id; the last rows seen: [{"direction":"Credit","hasReference":false},{"direction":"Debit","hasReference":false}]`. The sandbox lists a Debit and a Credit row for the book move, with no shared bank transaction id and no reference in either title. The fake and `assertBookMoveShape` need to change to match (see the test's own comment). One more cent moved to a throwaway sandbox wallet. Log (PC only): 06-ops\t1651-k2-main.log.

### K2 re-run with the field mapping fix (T-1672), 2026-12-17 ~20:05 Asia/Jerusalem, run by the owner
Main 10c42321 (T-1672, #1155 merged), the same variables as before, one cent moved to a throwaway sandbox wallet. The owner pasted the K2 block's printed line (the vitest summary line was not pasted; the printed booleans meet every condition of the block's assertion):
```
crowded book move sandbox: sharedId=true; rows=[{"direction":"Credit","hasId":true,"hasReference":true,"idIsPaymentId":false},{"direction":"Debit","hasId":true,"hasReference":true,"idIsPaymentId":false}]
```
- The two rows of a book move share one `id`, and our reference is in both rows' `summary`. PASSED.
- `idIsPaymentId=false`: the shared row id is not the payment id.
- The owner also received the bank's email confirmation of the $1 sandbox ACH, so it went through; the cancel's HTTP 400 is explained by that.
