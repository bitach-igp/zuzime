# Desktop handoff

Cloud sessions can't reach Zvi's Windows PC: Expo on a real phone, browser sign-ins, local secrets, files
under `C:\dev\bitach\IGP`. When a step needs the PC, don't block on it. This is the whole scope: real Postgres
and Docker builds are CI jobs, not requests.

## Asking (cloud session)
Commit `handoff/desktop/<T-NNNN>-<slug>.md` on your branch, push, mention it in the PR description,
and carry on with the rest of the card.

```
Task: T-NNNN · Branch: <branch> · Needs: device | browser | secrets | other
Why: one line on why the cloud can't do it
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm install --frozen-lockfile
2. pnpm --filter @zuz/tokens build
3. <exact command>
Expected: <what success looks like>
Report back: <logs / output / screenshot to commit>
```

Steps every request needs:
- A fresh runner worktree: `pnpm install --frozen-lockfile`, then `pnpm --filter @zuz/tokens build`, before
  any step that runs the demo, a console, the recordings or the screenshots (a fresh worktree has no
  `packages/tokens/dist`).
- A request that creates the `club_app` or `club_jit` role: right after the roles exist, its own
  `psql -c "grant connect on database club to club_app, club_jit"` step (one `-c` per dependent statement).
  `db/roles.sql` grants CONNECT to nobody; deployed databases get it from `db/prepare.mjs` step 2 and CI from
  its service-roles step, so a throwaway database needs the grant in the request; add `club_readonly` to it
  when the request logs in as that role.
- A request that needs an earlier tree (the commit before the card, to apply migrations up to the previous
  one) names it as a literal commit sha written when the request is committed (the `main` commit the branch
  started from), e.g. `git worktree add --detach t-base <sha>`; never `git merge-base HEAD origin/main` or
  any other base computed when the step runs, because the checker may run it after the merge, when that is
  `main` itself.
- A step that writes or edits a file (an env file, a key) runs a committed script (`node tools/...mjs`, or a
  `.ps1` under the request's card), never an inline PowerShell one-liner (its quoting can leave the file
  empty). The request's Expected says how to check the file is not empty without printing its contents.

Rules for requests: exact commands only, no "set up X"; no step may ask for a password, a payment, a
production deploy or deleting anything outside the repo.

## Answering (hourly desktop checker)
The scheduled "Kesher desktop checker" runs the steps on the PC in a separate worktree
(`C:\dev\bitach\IGP\05-code\_runner\kesher-club`), then on the same branch moves the request to
`handoff/done/` with a `## Result` section (outcome, trimmed output, date) and pushes. If it can't do a
step safely it writes `## Blocked` with the reason instead, and tells Zvi. The checker does not merge anything.

When the request's branch has already merged into `main` (or no longer exists), the result still goes
into the repo, never only into the checker's state file: the checker branches `handoff/<T-NNNN>-result`
from the current `main`, makes the same move to `handoff/done/` with the `## Result` (or `## Blocked`)
section, pushes that branch and opens a pull request to `main` titled
`chore(handoff): result for T-NNNN`. It never pushes to `main` itself; the PR is merged by the autopilot through its gate.

A test or tool that reads its own request file reads `handoff/done/` first and falls back to
`handoff/desktop/`, so the move never breaks it.
