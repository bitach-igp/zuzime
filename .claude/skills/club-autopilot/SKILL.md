---
name: club-autopilot
description: Run the Zuz card pipeline end to end - scout, code, check, PR, independent review, squash-merge - one card per commit and PR, with the bot identity, the procedural merge gate, up to three lanes, per-card logs, model split and revert rule. Use when asked to work cards autonomously, "own the pipeline", or merge ready PRs.
---

# Club autopilot: build, review, merge

Read `AGENTS.md` and `CLAUDE.md` first. This skill is the loop, not the rules.

## Identity and tools
- One identity: the GitHub App `zuz-autopilot` (login `zuz-autopilot[bot]`), installed on this repository and the private one. It is the
  only identity that posts `autopilot/review`, opens and merges pull requests and commits. Never the owner's account, a personal token
  or `GITHUB_TOKEN`.
- The orchestrator mints a short-lived installation token from the App's key: the session variable `AUTOPILOT_APP_ID` is the App id,
  `AUTOPILOT_APP_KEY_B64` is the base64 of the PEM (decode with `base64 -d` into a pipe or a variable, sign the App JWT, exchange it at
  `POST /app/installations/{id}/access_tokens`). Never print the key or a token, never write one to a file in the repository.
- Commit with `git -c user.name="$AUTOPILOT_GIT_NAME" -c user.email="$AUTOPILOT_GIT_EMAIL" commit`, set to the App's bot identity:
  `zuz-autopilot[bot]` and `<app-user-id>+zuz-autopilot[bot]@users.noreply.github.com`.
- Transition rule: the only transition state is the exact placeholder `PASTE_BASE64_OF_PEM_HERE`. In it, a session
  keeps its present attribution and says so in the PR body; `autopilot/review` is posted with the current identity and the gate accepts
  it from that identity. An unset variable, or any other value that cannot decode and mint an installation token, stops the session (no fallback attribution). After the
  transition only `zuz-autopilot[bot]` counts as the poster of `autopilot/review`.
- The token reaches `gh` as `GH_TOKEN` in the process environment only: never written to a file, never echoed.
- The status is posted by the same App that merges, so it is a record, not an independent control.
- Message: `feat(scope): what [T-NNNN]`. One card per commit and per PR.
- PRs and merges use the GitHub REST API through `gh api` (never GraphQL). Squash merge:
  `gh api -X PUT repos/{o}/{r}/pulls/N/merge -f merge_method=squash -f sha=<reviewed head>`.
  Bring a PR up to date: `gh api -X PUT repos/{o}/{r}/pulls/N/update-branch`.
- Check runs: `gh api repos/{o}/{r}/commits/<sha>/check-runs`.
- Never force-push to main, bypass protection, or merge a stacked PR before its base.
- The orchestrator never pushes to `main` directly and merges only when the gate below holds.

## Per card
1. **Scout** (the `scout` subagent, Haiku, read-only): card, review finding, cited code. Report files to change, prior art,
   exact types/APIs, risks, at most 60 lines with paths. Verify its claims before relying on them.
2. **Code** (the `coder` subagent, Sonnet, in the card's lane worktree; Opus codes Terraform and infra cards): test first, then the fix. Touch only the card's files (shared plumbing: `apps/api/src/app.ts`,
   `apps/api/src/routes.ts`, `HEADER_OPS` in `packages/sdk/src/client.ts`; say so in the PR). Run
   `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm trace` (plus `pnpm db:lint` for a migration) before pushing.
3. **Review**: a fresh subagent given the card and the PR diff only, never your reasoning: `reviewer-money` (Opus)
   for every card that moves money or touches auth (ledger, wallet, card, p2p, payouts, fx, auth, agent; as of
   2026-11-04 this included T-0539..T-0546, T-0312, T-0658, T-1018, T-0659, T-0660) and for every Terraform or infra
   card (`infra/`, `.github/workflows/`, IAM, KMS, deploy tooling), `reviewer` (Sonnet) for every other card. It reports: does it do what the card asks, bugs and edge cases, weak tests, changes outside the card;
   then `APPROVE` or `CHANGES NEEDED`. At most two fix rounds; then the `triage` agent (Opus, read-only, given the card, the diff and both review reports; see Cost control), and if that
   does not resolve it label the PR `needs-human`, leave it open, move on.
   After the verdict on the head SHA, post the commit status `autopilot/review` with `POST /repos/{o}/{r}/statuses/{sha}`: `success` on
   APPROVE, `failure` on CHANGES NEEDED, the reviewer agent's name in the description. It is a record of the verdict that the audit and a
   person can read; GitHub does not enforce it. A new push needs a new verdict.
4. **Lanes**: up to three, each a `git worktree` on its own branch. Choose them with
   `node tools/cards/graph.mjs lanes --max 3 --in-flight T-NNNN ...` (the cards already running, as the script header says). A card
   that touches shared plumbing (`apps/api/src/app.ts`, `apps/api/src/routes.ts`, `HEADER_OPS`) runs alone. Scout the next card while CI
   runs on the current one.

## Merge gate (all must hold)
The orchestrator reads the check runs and statuses of the head SHA itself and merges only when every rule holds on that same SHA. The CI
job list comes from the base branch's `ci.yml` (`GET /repos/{o}/{r}/contents/.github/workflows/ci.yml?ref=<base>`), never from the pull
request's own copy, so a pull request that renames or removes a job cannot pass on its own; it goes to the owner.
The gate tests the merge result, not an older tree (T-1643). Read the facts from the REST API, pass them to `mergeGate()` in
`tools/release/merge-gate.mjs` (pure, no network) and do what its `next` says: `merge`, `update-branch`, `dispatch`, `wait` or `refuse`.
- The tested head contains the current base tip: `GET compare/{baseTip}...{head}` has `behind_by === 0` (`headContainsBase`).
  If not, `PUT .../pulls/N/update-branch` (never a rebase or force-push) and start over on the new head. Two PRs that each pass alone
  can break `main` together, so a green run for an older head or an older base proves nothing.
- A green full CI run on that exact head: the run's `head_sha` is the head, `changes` succeeded, and every job of the base branch's
  `ci.yml` (matrix expanded, T-0098) succeeded, or was skipped by its own `if:` while `changes` succeeded. A run for another sha does not count.
  A `pull_request` run whose `changes` job is skipped (the `claude/` and draft skip, T-1424, T-1407) is not a run at all, even when GitHub
  reports it completed without a failure. Never merge on red or pending; a failed or cancelled run, or one whose jobs differ from the
  base list, answers `refuse`. Re-run the failed jobs of that run once if flaky (`POST .../actions/runs/{id}/rerun-failed-jobs`, not a
  new dispatch); after that the head needs a fix commit.
- Building the input (`{o}/{r}` is the repository). `jobs`: the job names of the base branch's `ci.yml`, matrix expanded, as T-0098 reads them.
  `runs`: only runs of the `ci.yml` workflow for the head, never every workflow:
  `GET /repos/{o}/{r}/actions/workflows/ci.yml/runs?head_sha=<head>` (no `event` filter: `pull_request` and `workflow_dispatch` runs both count).
  Each run's `jobs`: `GET /repos/{o}/{r}/actions/runs/{id}/jobs?filter=latest` (name and conclusion). Never `filter=all`: after a re-run
  it lists the failed jobs twice, and the duplicated names end in `refuse` (jobs differ from the base list).
- Money, auth and infra cards get one dispatched full run first when the PR is on a `claude/` branch or is a draft (`fullRunRequired`: the card's
  Reviewer line names `reviewer-money`, or the PR changes `db/migrations/`, `infra/` or `.github/workflows/`): on `dispatch`, call
  `POST /repos/{o}/{r}/actions/workflows/ci.yml/dispatches -f ref=<head branch>` (the `workflow_dispatch` trigger in `ci.yml`; `changes`
  classifies everything on a dispatch), then wait for it. One dispatched run per head: a second dispatch on the same ref cancels the first,
  so re-dispatch only after a new head, never after a failed run. The helper cannot see a run that was dispatched but is not yet listed:
  after a `dispatch`, do not call `mergeGate()` again until a `workflow_dispatch` run with `head_sha` equal to the head appears in the runs list
  (poll the list), and never dispatch twice for one head. Calling it earlier would answer `dispatch` again.
- A `wait` that lasts more than 30 minutes with no run appearing for the head is reported to the user as a stuck PR (no auto-label, no re-dispatch).
- Any other agent PR (`claude/` branch or draft, not a money, auth or infra card) has no CI to wait for: the local gate is the gate.
  Run `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm trace` (plus `pnpm db:lint` after a migration) on the head that contains
  the base tip and paste the commands and counts in the PR body; pass `localGate: 'green'` for that head. A PR from any other branch waits for the run its pushes start.
- Serial merges: one PR at a time. Immediately before `PUT .../pulls/N/merge` (with `sha` = the tested head, T-0098) read `baseTip` again;
  if the base moved, go back to the first rule. Two merges are never in flight together.
- The desktop checker is outside this repository and does not merge: it serves devices, browser sign-ins and local secrets only.
- Reviewer said APPROVE on the final diff (re-review after any fix commit), and `autopilot/review` is `success` on the head, posted by `zuz-autopilot[bot]` (during the transition, by the current identity).
- Any desktop handoff the card needs (a device, a browser sign-in, a local secret) has a `## Result` with a passing outcome in `handoff/done/` on the branch (a `## Blocked` section is not a pass).
- No open owner decision on the card.
If a merge is refused, do not work around it: report the refusal and its reason to the user and leave the PR open. Do not label it, do
not merge another way and do not push to `main`.

## CI and the desktop
Real Postgres and Docker are CI jobs: the `postgres` job proves that a migration applies (roles, `db/migrate.mjs` twice, the real-Postgres
suites), so the gate above covers it. The desktop handoff (`handoff/README.md`) stays for devices, browser sign-ins and local secrets.

## Before and after merging
- Before merging, write `docs/ops/autopilot-log/T-NNNN.md` in the card's own PR, in the format of `docs/ops/autopilot-log/README.md`:
  date, card, PR, reviewer verdict, CI as of the final push. It is the card's own file, so two PRs never conflict on it.
  `docs/ops/autopilot-log.md` is frozen; do not append to it.
- After merging, report one line: card, PR, reviewer verdict, CI.
- After a squash-merge, run `git log --format=%s origin/main > <file>` and `node tools/cards/graph.mjs stale --git-log <file>`;
  any card it lists (its STATUS or README row still says the PR is pending, open or a draft) is set right in the next status
  PR, the pattern of the `docs(specs): mark T-NNNN BUILT` PRs. `stale --check` is for a person or a status PR; it is not wired
  into `pnpm test`, where the real-tree test only prints stale cards as warnings. The check needs a non-shallow clone (the
  real-tree test skips with a notice in a shallow one).
- If a merge turns main red: open a revert PR immediately (same gate except the review: the owner's rule, since a
  revert restores code that was already reviewed), then reopen the card. The same rule covers a red staging smoke after an automatic
  staging deploy, and an open `main-audit` issue when that audit exists: stop taking cards until the owner closes it. A prod Verify
  failure on provenance stops the pipeline the same way.
- Prod: the orchestrator never approves the AWS pipeline's manual approval and holds no AWS credentials.
- Commits also carry the trailers the session gives (Co-Authored-By, Claude-Session).

## Cost control
A session's credits are shared across a five-hour window; spend them deliberately.

Model routing. Subagent definitions live in `.claude/agents/` and pin the model:

| Model | Used for | Agent |
|---|---|---|
| Haiku | scouts, mechanical edits (renames, doc edits), log rows, CI log reading | `scout` |
| Sonnet | default coder (except infra cards); reviewer for cards that neither move money, touch auth nor change infra | `coder`, `reviewer` |
| Opus | reviewer for every money-path, auth, Terraform or infra card; coder for Terraform and infra cards; card slicing and planning (`club-task-slicer`); triage after a card fails two fix rounds, before labelling `needs-human` | `reviewer-money`, `slicer`, `triage` |
| Fable (Mythos tier) | not in the default loop; only when the owner asks (for example a ledger or money-movement architecture review) | none |

- Give a reviewer the card and the diff only, and ask for a report under 300 words. After a fix commit the reviewer that approves reads the full final diff; the delta since the last round only tells it where to look first.
- Run the whole check set (`pnpm typecheck`, `lint`, `test`, `trace`) before pushing, including other packages' tests when a shared behaviour changed; a CI-only failure costs a round trip.
- Do not poll. Subscribe to the PR and end the turn; the CI event wakes the session. Events for an older head are not the current head's result.
- Up to three lanes (see Per card); merges stay serial. Autopilot keeps running, card after card, until the user says stop (stated 2026-11-05). Pause only on an explicit stop, or when every remaining card needs a decision from the user (then list the decisions and wait).
