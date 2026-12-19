---
description: Work the card pipeline (scout, code, review, merge) per the club-autopilot skill
argument-hint: "[card ids or branch names, in order]"
---
Use the `club-autopilot` skill. Work these in order, one card per commit and PR: $ARGUMENTS
If no arguments are given, read the newest files in `docs/ops/autopilot-log/` (one per card; the older `docs/ops/autopilot-log.md` is frozen) and continue with the next card or open PR.
Report one line per merge: card, PR, reviewer verdict, CI.
Keep going card after card until the user says stop; a request to throttle means cheaper models, not pausing. Only stop when told to, or when every remaining card needs a decision from the user.
