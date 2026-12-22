# Sandbox contract runs (T-0690)

Every adapter passes its port's contract suite on each PR against an in-memory fake. A fake cannot notice a vendor changing its
sandbox, so `.github/workflows/sandbox-contract.yml` runs the suites that can run unattended against the real sandboxes, weekly (Mondays
03:17 UTC; nightly until T-1384, cut to save Actions minutes) and on demand (Actions tab, "sandbox-contract", Run workflow).

## How it behaves

- Runs on a schedule and on `workflow_dispatch` only. There is no `pull_request` trigger, so a fork never reaches the secrets, and
  each job also refuses a forked repository.
- One job per port. A job runs its suite only when every required secret for it is set; otherwise it prints a notice ("no sandbox key
  yet") and succeeds. A port with no key is a skip, never a red run.
- A failing suite opens an issue titled `Sandbox contract failing: <port>` (port is `stripe`, `twilio`, `postmark`, `expo` or
  `crowded`), or comments on the open one with that title. Close the issue once the suite is green again. The workflow sets no
  labels. Permissions are `contents: read` for every job and `issues: write` only on the port jobs.
- No key here may be a live key: Stripe takes a test-mode key (`sk_test_` / `rk_test_`; the suite refuses anything else), Twilio test
  credentials or a trial account, Postmark an `POSTMARK_API_TEST` server token or a sandbox server, Expo any well-formed token.

## Secret names

Add them under Settings, Secrets and variables, Actions, as repository secrets. The names are the environment variables the tests
read. "Required" means the job skips unless all of them are set.

| Port (job) | Required secrets | Optional secrets | Suite |
|---|---|---|---|
| `stripe` | `STRIPE_SANDBOX_SECRET_KEY`, `STRIPE_SANDBOX_BILLING_WEBHOOK_SECRET` | | `Stripe sandbox smoke` in `packages/adapters/src/sandbox.contract.test.ts` |
| `twilio` | `SANDBOX_TWILIO_ACCOUNT_SID`, `SANDBOX_TWILIO_AUTH_TOKEN`, `SANDBOX_TWILIO_FROM`, `SANDBOX_TWILIO_TO` | | `NotifyPort contract: twilio sandbox` |
| `postmark` | `SANDBOX_POSTMARK_SERVER_TOKEN`, `SANDBOX_POSTMARK_FROM`, `SANDBOX_POSTMARK_ALIAS`, `SANDBOX_POSTMARK_TO` | | `NotifyPort contract: postmark sandbox` |
| `expo` | `SANDBOX_EXPO_PUSH_TOKEN` | `SANDBOX_EXPO_ACCESS_TOKEN` | `NotifyPort contract: expo sandbox` |
| `crowded` | `CROWDED_SANDBOX_TOKEN` | `CROWDED_BASE_URL` (defaults to the sandbox host), `CROWDED_SANDBOX_CHAPTER_ID` (the sandbox platform chapter's id; without it the member-accounts block, T-0699, is skipped) | `packages/adapters/src/crowded/sandbox.test.ts` and `Crowded member accounts sandbox` in `packages/adapters/src/sandbox.contract.test.ts` |

The workflow also uses the built-in `GITHUB_TOKEN` (to file issues); it is not something to add.

## Running one port, or the Crowded probe, on demand

A manual run ("Run workflow", or `gh workflow run sandbox-contract.yml`) takes two inputs. The weekly schedule has none: it always runs every
port and never the probe.

- `ports`: `all` (the default) or a comma list of port names with no spaces, from `stripe`, `twilio`, `postmark`, `expo`, `crowded`. Whole
  names are matched, so `crowded,expo` runs those two and `crowdedx` runs none. A value that names no port runs no port job, and the run
  shows every job as skipped. The "Ports with no sandbox suite" notice runs only for `all`. The Twilio, Postmark and Expo jobs send a test
  SMS, email and push, so pick the port you mean.
- `crowded_row_link_probe`: `false` (the default) or `true`. When `true` and the `crowded` port is selected, the Crowded job runs one more
  step after its suite: the row-link probe of T-1682 (`Crowded row link sandbox` in `packages/adapters/src/sandbox.contract.test.ts`). The
  step is the only place that sets `CROWDED_SANDBOX_ROW_LINK`, so the suite step and the weekly run leave the probe skipped.

Only the Crowded suite, with the probe:

    gh workflow run sandbox-contract.yml -f ports=crowded -f crowded_row_link_probe=true

What it moves, all in the Crowded SANDBOX (the test refuses any other host): one 1-cent book move to a throwaway wallet, and at most two
1-dollar ACHes to the saved sandbox recipient (the first is driven through the sandbox simulate, the second is cancelled at once). The
counts are enforced in code, not by this workflow. Each run sends them again, so run it once per question.

GitHub Actions logs in this public repository are public, so the probe prints names, booleans and counts only (field names, row and
failure counts, seconds and plain status words; a refused call's message is cut and has ids, emails and digit runs masked).
The token is never printed: it stays in the repository secret `CROWDED_SANDBOX_TOKEN` (with `CROWDED_SANDBOX_CHAPTER_ID` and `CROWDED_BASE_URL`), which
the job reads, so the person or agent who starts the run never sees it. A failed probe fails the job and files the usual issue.

## Per-diem move check, run by a person (T-1729)

It runs the real per-diem move (`runPerDiemMove`) through the real Crowded adapter against the Crowded SANDBOX: **one cent** from per-diem
account A to per-diem account B of one home chapter (two bank legs, through that chapter's checking account), a replay of the same workflow id
that must send nothing, then one cent back from B to A under a second workflow id (two more legs). The database is a throwaway one inside the
process. No workflow runs it, it refuses any host but the sandbox's, and the amount is fixed in code.

Before you start:

- In the repository root, on Node 22: `pnpm install --frozen-lockfile`.
- Nothing else should be moving money in that chapter while it runs: the check expects checking to end each move where it started.

The values it needs. Type them on your own PC; never paste them into a file, an issue or a chat.

| Variable | What it is | Where to find it |
|---|---|---|
| `CROWDED_SANDBOX_TOKEN` | the Crowded SANDBOX API token | your Crowded sandbox access |
| `CROWDED_SANDBOX_CHAPTER_ID` | the home chapter that holds BOTH per-diem accounts (not necessarily the platform chapter of the other suites) | `GET /chapters` (the commands below) |
| `CROWDED_SANDBOX_PERDIEM_SENDER_ACCOUNT_ID` | account A: `perdiem`, open, at least 1 cent available | `GET /chapters/{id}/accounts` |
| `CROWDED_SANDBOX_PERDIEM_RECIPIENT_ACCOUNT_ID` | account B: `perdiem`, open, another account of the same chapter | `GET /chapters/{id}/accounts` |

`SANDBOX_CONTRACTS=1` and `CROWDED_SANDBOX_PERDIEM_MOVE=1` switch it on. Optional: `CROWDED_SANDBOX_PERDIEM_KEEP=1` leaves the cent with B (no
return). `CROWDED_BASE_URL` must be unset or exactly the sandbox URL.

PowerShell:

    $s = Read-Host -AsSecureString "Crowded sandbox token"
    $env:CROWDED_SANDBOX_TOKEN = [System.Net.NetworkCredential]::new('', $s).Password
    Remove-Variable s
    $api = "https://sandbox-api.crowdedfinance.com/api/v1"
    $auth = @{ Authorization = "Bearer $env:CROWDED_SANDBOX_TOKEN" }

    # The chapter ids, then the chosen chapter's per-diem accounts (id and status only).
    (Invoke-RestMethod -Headers $auth -Uri "$api/chapters").data | Select-Object id, name
    $env:CROWDED_SANDBOX_CHAPTER_ID = Read-Host "Home chapter id"
    $r = (Invoke-RestMethod -Headers $auth -Uri "$api/chapters/$env:CROWDED_SANDBOX_CHAPTER_ID/accounts").data
    if ($r.data) { $r = $r.data }
    $r | Where-Object product -eq 'perdiem' | Select-Object id, status

    $env:CROWDED_SANDBOX_PERDIEM_SENDER_ACCOUNT_ID = Read-Host "Sender per-diem account id"
    $env:CROWDED_SANDBOX_PERDIEM_RECIPIENT_ACCOUNT_ID = Read-Host "Recipient per-diem account id"
    $env:SANDBOX_CONTRACTS = "1"
    $env:CROWDED_SANDBOX_PERDIEM_MOVE = "1"
    pnpm --filter @zuz/api exec vitest run src/wallet/per-diem-move.sandbox.test.ts --reporter=verbose

    # Afterwards, always:
    Remove-Item Env:CROWDED_SANDBOX_TOKEN, Env:CROWDED_SANDBOX_PERDIEM_MOVE, Env:SANDBOX_CONTRACTS
    Remove-Variable auth

bash:

    read -rsp "Crowded sandbox token: " CROWDED_SANDBOX_TOKEN; echo; export CROWDED_SANDBOX_TOKEN
    api=https://sandbox-api.crowdedfinance.com/api/v1
    show='let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{const d=JSON.parse(s).data;for(const a of d.data??d)console.log(a.id,a.product??a.name,a.status??"")})'

    # The chapter ids, then the chosen chapter's accounts (use the `perdiem` rows). The token goes to curl on stdin, not on the command line.
    printf 'header = "Authorization: Bearer %s"\n' "$CROWDED_SANDBOX_TOKEN" | curl -sS -K - "$api/chapters" | node -e "$show"
    read -rp "Home chapter id: " CROWDED_SANDBOX_CHAPTER_ID; export CROWDED_SANDBOX_CHAPTER_ID
    printf 'header = "Authorization: Bearer %s"\n' "$CROWDED_SANDBOX_TOKEN" | curl -sS -K - "$api/chapters/$CROWDED_SANDBOX_CHAPTER_ID/accounts" | node -e "$show"

    read -rp "Sender per-diem account id: " CROWDED_SANDBOX_PERDIEM_SENDER_ACCOUNT_ID; export CROWDED_SANDBOX_PERDIEM_SENDER_ACCOUNT_ID
    read -rp "Recipient per-diem account id: " CROWDED_SANDBOX_PERDIEM_RECIPIENT_ACCOUNT_ID; export CROWDED_SANDBOX_PERDIEM_RECIPIENT_ACCOUNT_ID
    SANDBOX_CONTRACTS=1 CROWDED_SANDBOX_PERDIEM_MOVE=1 pnpm --filter @zuz/api exec vitest run src/wallet/per-diem-move.sandbox.test.ts --reporter=verbose

    # Afterwards, always:
    unset CROWDED_SANDBOX_TOKEN

Reading the output. Every line is fixed words, leg names (`out`: A to checking, `in`: checking to B, `undo`: checking back to A), states,
true or false, counts, milliseconds, and an error's class and code. A pass ends `result: PASS`, with `new_payments=0` on the `replay` line and,
unless you kept the cent, `return: balances_as_found=true`. It is safe to share those lines.

If it does not pass:

- `refused: <VARIABLE> ...`: that variable is missing or wrong. Nothing was requested.
- `not_finished leg=...`: the bank had not finished that leg after a minute. Nothing was sent under a new id. The leg may still complete at
  the bank and nothing continues the move after the command ends, so look at the three accounts in the sandbox before running it again.
- `note: the cent may be in home checking`: A was debited and neither B nor A was credited.
- `return: FAILED the one cent was not returned`: the cent left A and is not back. Look at B and checking in the sandbox.
- A run you stop with Ctrl+C can leave a move half done in the same way.

## Ports with no sandbox suite yet

Airalo, Cover Genius, WorkOS and Apple/Google sign-in have contract suites against their fakes only. No test reads a sandbox
credential for them, so this workflow has nothing to run and lists them in a notice. When one gains a sandbox suite, add its job
to the workflow, its secret names to the table above and to `tools/release/sandbox-contract-workflow.test.mjs`'s expectations.
(`packages/adapters/README.md` names the vendor credentials those adapters take in production; those are not Actions secrets here.)

## Crowded per-diem and card adapters (T-1192)

`PROVIDER_MEMBER_ACCOUNT=crowded` binds `CrowdedPerDiemAccounts` (capability `member-account`) and `CrowdedMemberCards` (`member-card`) over
one `CrowdedClient`, in `sandbox` mode, from `CROWDED_BASE_URL`, `CROWDED_API_TOKEN` and `CROWDED_MEMBER_HMAC_KEY` (32 or more characters, no
default); a missing one stops the process at boot. `memberAccountContract` and `memberCardContract` run against `FakeCrowded` on every PR and,
when `CROWDED_SANDBOX_TOKEN` is set, against the sandbox in the scheduled `crowded` job above, with the same suites in both places.

Amounts are integer US cents on the wire. A per-diem funding of 12.34 USD (`Money` 1234n) goes to the vendor as the JSON number `1234`: never
`12.34` and never a string. `FakeCrowded` refuses both (a book item whose amount is not a positive integer fails with `VALIDATION_ERROR`), and
the unit tests with an injected `fetch` assert the body.
