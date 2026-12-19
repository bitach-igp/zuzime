# Autopilot log, one file per card

Each card gets `docs/ops/autopilot-log/T-NNNN.md`, written in the card's own PR, so two cards in flight never touch the same file.
The older rows are in `docs/ops/autopilot-log.md`, which is frozen. See `.claude/skills/club-autopilot`.

A file has a title line and one table row:

```
# T-NNNN

| Date | Card | PR | Reviewer | CI |
|---|---|---|---|---|
| 2026-12-19 | T-NNNN | #NNN | Opus APPROVE (1 fix round) | green |
```

- Date: the day of the final push, `YYYY-MM-DD`.
- Card and PR: the card id and the pull request number (`pending` until the PR exists, then set in the PR).
- Reviewer: the model, the verdict on the final head, and the fix rounds; `pending` before the review.
- CI: the result of the full run on the final head, or the local gate counts for a branch with no CI run.

Free text after the row is allowed (what the card did, the checks that proved it), under the public-repository rules in `docs/setup/public-repo.md`.
