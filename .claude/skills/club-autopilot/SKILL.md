---
name: club-autopilot
description: Run the Zuz card pipeline end to end - scout, code, check, PR, independent review, squash-merge - one card per commit and PR, with the merge gate, model split, real-Postgres handoff and revert rule. Use when asked to work cards autonomously, "own the pipeline", or merge ready PRs.
---

# Club autopilot: build, review, merge

Read `AGENTS.md` and `CLAUDE.md` first. This skill is the loop, not the rules.

## Identity and tools
- Commit with `git -c user.name="Zvi Landsman" -c user.email="spl13@columbia.edu" commit`.
- Message: `feat(scope): what [T-NNNN]`. One card per commit and per PR.
- PRs and merges use the GitHub REST API through `gh api` (never GraphQL). Squash merge:
  `gh api -X PUT repos/bitach-igp/zuzime/pulls/N/merge -f merge_method=squash`.
  Bring a PR up to date: `gh api -X PUT repos/bitach-igp/zuzime/pulls/N/update-branch`.
- Check runs: `gh api repos/bitach-igp/zuzime/commits/<sha>/check-runs`.
- Never force-push to main, bypass protection, or merge a stacked PR before its base.

## Per card
1. **Scout** (the `scout` subagent, Haiku, read-only): card, review finding, cited code. Report files to change, prior art,
   exact types/APIs, risks, at most 60 lines with paths. Verify its claims before relying on them.
2. **Code** (you): test first, then the fix. Touch only the card's files (shared plumbing: `apps/api/src/app.ts`,
   `apps/api/src/routes.ts`, `HEADER_OPS` in `packages/sdk/src/client.ts`; say so in the PR). Run
   `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm trace` (plus `pnpm db:lint` for a migration) before pushing.
3. **Review**: a fresh subagent given the card and the PR diff only, never your reasoning: `reviewer-money` (Opus)
   for every card that moves money or touches auth (ledger, wallet, card, p2p, payouts, fx, auth, agent; as of
   2026-11-04 this included T-0539..T-0546, T-0312, T-0658, T-1018, T-0659, T-0660) and for every Terraform or infra
   card (`infra/`, `.github/workflows/`, IAM, KMS, deploy tooling), `reviewer` (Sonnet) for every other card. It reports: does it do what the card asks, bugs and edge cases, weak tests, changes outside the card;
   then `APPROVE` or `CHANGES NEEDED`. At most two fix rounds; then triage with Opus (see Cost control), and if that
   does not resolve it label the PR `needs-human`, leave it open, move on.
4. **Parallelism**: scout the next card while CI runs on the current one; code one card at a time, each on its
   own branch.

## Merge gate (all must hold)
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
- The hourly desktop checker that also merges ready branches is outside this repository: it does not run this helper, and its own merge
  rule is changed on the PC, not here.
- Reviewer said APPROVE on the final diff (re-review after any fix commit).
- Any real-Postgres handoff for the card has a `## Result` with a passing outcome in `handoff/done/` on the branch (a `## Blocked` section is not a pass).
- No open owner decision on the card.
If a merge is refused, do not work around it: label `ready-to-merge` and leave the PR open (apply that label only when the gate above is otherwise fully met; never on a `needs-human` PR, and never mark such a PR done, so the checker skips it); the hourly desktop
checker merges ready PRs whose card is done and CI is green (see AGENTS.md, "Steps that need the desktop").

## Real Postgres
Migrations applying and concurrency races cannot run in the cloud. Commit `handoff/desktop/T-NNNN-slug.md`
per `handoff/README.md`, push, wait for the checker's PASS on the branch before merging.

## Before and after merging
- Before merging, append one line to `docs/ops/autopilot-log.md` in the card's own PR (a one-line append;
  if it conflicts after update-branch, keep both lines): date, card, PR, reviewer verdict, CI as of the final push.
  That file is a permitted shared file (a fourth exception to the card's-files-only rule).
- After merging, report one line: card, PR, reviewer verdict, CI.
- After a squash-merge, run `git log --format=%s origin/main > <file>` and `node tools/cards/graph.mjs stale --git-log <file>`;
  any card it lists (its STATUS or README row still says the PR is pending, open or a draft) is set right in the next status
  PR, the pattern of the `docs(specs): mark T-NNNN BUILT` PRs. `stale --check` is for a person or a status PR; it is not wired
  into `pnpm test`, where the real-tree test only prints stale cards as warnings. The check needs a non-shallow clone (the
  real-tree test skips with a notice in a shallow one).
- If a merge turns main red: open a revert PR immediately (same gate except the review: the owner's rule, since a
  revert restores code that was already reviewed), then reopen the card.
- Commits also carry the trailers the session gives (Co-Authored-By, Claude-Session).

## Cost control
A session's credits are shared across a five-hour window; spend them deliberately.

Model routing (2026-12-06: the owner upgraded the Claude plan, so the 2026-11-04 credit throttle is lifted and the
original Opus-for-money-paths rule is restored). Subagent definitions live in `.claude/agents/` and pin the model:

| Model | Used for | Agent |
|---|---|---|
| Haiku | scouts, mechanical edits (renames, doc edits), log rows, CI log reading | `scout` |
| Sonnet | default coder (except infra cards); reviewer for cards that neither move money, touch auth nor change infra | `reviewer` |
| Opus | reviewer for every money-path, auth, Terraform or infra card; coder for Terraform and infra cards; card slicing and planning (`club-task-slicer`); triage after a card fails two fix rounds, before labelling `needs-human` | `reviewer-money`, `slicer` |
| Fable (Mythos tier) | not in the default loop; only when the owner asks (for example a ledger or money-movement architecture review) | none |

- Give a reviewer the card and the diff only, and ask for a report under 300 words. After a fix commit the reviewer that approves reads the full final diff; the delta since the last round only tells it where to look first.
- Run the whole check set (`pnpm typecheck`, `lint`, `test`, `trace`) before pushing, including other packages' tests when a shared behaviour changed; a CI-only failure costs a round trip.
- Do not poll. Subscribe to the PR and end the turn; the CI event wakes the session. Events for an older head are not the current head's result.
- One card at a time. Autopilot keeps running, card after card, until the user says stop (stated 2026-11-05). Pause only on an explicit stop, or when every remaining card needs a decision from the user (then list the decisions and wait).
