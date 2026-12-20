# Push-to-main audit

`.github/workflows/main-audit.yml` runs `tools/main-audit.mjs` (T-0080) on every push to `main` (the pushed range, first parent) and once a day
over the commits of the last 26 hours. It flags; it reverts nothing.

## What an issue means

Each issue is labelled `main-audit`, names one commit or one push, and carries a hidden marker so the same finding never opens a second issue,
even after the first one is closed. A commit passes when it is the merge commit of a merged pull request into `main` and the pull request's final
head carries an `autopilot/review` status in state `success` as its latest record, posted by the login in the repository variable
`AUTOPILOT_REVIEW_LOGIN`. A record from any other login does not count. The findings:

- The commit is not the merge commit of a merged pull request into `main` (a direct push).
- The pull request's head has no `autopilot/review` record from that login, or the latest one is not `success` (a `success` on an earlier head does not count).
- A push was forced, or its `before` commit is not an ancestor of `after`.
- A push changed `.github/workflows/main-audit.yml` or `tools/main-audit.mjs`.

An open `main-audit` issue stops the autopilot: no new card is taken until it is closed (the revert rule in the `club-autopilot` skill).

## Closing an issue

- Fix it: revert or replace the commit through a reviewed pull request, then close the issue.
- Or accept it: if the commit must ship, add it to `PROVENANCE_ACCEPTED_COMMITS` (T-0082) and close the issue with a note saying so.

## Setting the variable

The audit reads the repository variable `AUTOPILOT_REVIEW_LOGIN`, which is the App's bot login, `zuz-autopilot[bot]`. Set it only after the App's
key mints installation tokens and a merged pull request has carried an `autopilot/review` status posted by that login: until then every merge
would open an issue, and an open issue stops the autopilot. With the variable unset or empty the run fails closed: a red run and no issue.
A REST error also fails the run.

## Limit

The audit is an early warning, not a control. A `push` run executes the workflow file and the script as they are in the pushed commit, and the
scheduled run uses `main`'s copy, which that same push changed. So one direct push that edits or deletes `main-audit.yml` or `tools/main-audit.mjs`
(or turns Actions off) silences the audit, including for itself. The issue for a changed audit file helps only when the change is honest. The check
that a push cannot remove is the prod pipeline's provenance step (T-0082), which runs in AWS from code an administrator applied and refuses to
release a commit that did not arrive through a merged pull request with an `autopilot/review` approval record. Only a holder of the App's private
key can forge that record; the AWS approver reading the diff (T-0096) is the final gate.
