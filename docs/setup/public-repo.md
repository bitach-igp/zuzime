# Public repository rules

This repository is public on GitHub. Anything that reaches it can be read by anyone, and a copy outlives its
removal. This page says what may and may not be committed, logged or posted here, where the rest goes, who to
ask, and the checklist a reviewer runs. It applies to people and to agents, to code and to prose.

## What is public

- Every file at every commit. History is included: a deleted line stays readable in old commits, forks and clones.
- Workflow run logs and step headers. An `env:` block is printed in each step's header.
- Job summaries.
- Uploaded artifacts, downloadable by any signed-in GitHub user while they are retained.
- PR titles, bodies, review comments and bot comments, with their edit history.
- Issues.
- `handoff/` requests and results.
- Values read from repository variables (`vars.*`; T-1407): their values print unmasked in logs and step headers wherever a workflow uses them.

## Never commit, log or post

- AWS account ids (real ones; fixtures such as `111111111111` and `123456789012` are fine).
- Role and resource ARNs, and resource ids from a Terraform plan or state.
- Internal hostnames and private addresses: load balancer and database endpoints, address allow-lists.
- Credentials, and where they are kept. Secret names are fine.
- Vendor contract terms and prices that are not already public.
- Security findings, and any statement that a control is missing.
- Owner decisions, and open owner questions about risk or vendors.
- Personal data of anyone.

## Where it goes instead

- The private ZuZ Project docs, outside this repository.
- A card or a doc refers to a private item by its id only (`PRV-NNN`, numbered in the private docs), never by
  restating it.
- A value a workflow needs goes in Actions secrets, never in variables and never in the workflow text.

## Allowed

- What the code does, and the test that proves it.
- The public product domain and the public endpoints it already serves.
- Secret names.
- Fixture ids.
- Links to run pages.

## Logs

- A workflow reads ids and ARNs from secrets.
- It masks (`::add-mask::`) any value it derives, before it prints anything. Masking hides only the exact string: a transformed value (base64, a substring, a JSON field) is not masked unless it is masked too.
- It prints no `env`, no `set -x`, no `terraform output` and no `aws sts get-caller-identity` result.
- Terraform output reaches the log only as the redacted summary of T-1570 and T-1573.

## Who to ask

The owner (Zvi). An agent that is unsure puts the item in its session report for the main session. It never goes
in a commit, a PR body, a comment or a handoff file.

## Reviewer checklist

Run it on the diff, the PR body and the commit message, and copy the numbered result into the verdict.

1. No 12-digit account id or ARN outside the allowlisted fixtures.
2. No hostname or address that is not public.
3. No finding, and no statement that a control is missing.
4. No owner decision or open question about risk or vendors in prose (a `PRV-` id instead).
5. A workflow change prints no new value and masks what it derives.
6. No new artifact, job summary or comment carries a plan, a scan report or an id.
7. The PR body and the commit message pass the same checks.

A failed item makes the verdict CHANGES NEEDED.

## Lint

`tools/public-text.mjs` (T-1574) reads the tracked files and counts, per rule, the text this page forbids: `account-id`
and `arn-account` in every file type; `internal-host` (AWS-internal DNS names, `*.internal`, private IPv4 addresses),
`gap-phrase` (a statement that a control is missing, a risk is accepted or a finding is open) and
`credential-location` (where a credential or a copy of it is kept) in `.md` files only, so a CIDR in Terraform or a
test passes. Fixtures pass: one repeated digit, `123456789012`, a UUID or hex run, an E.164 phone number.

- Run `node tools/public-text.mjs`. CI runs it as the smoke test of `tools/public-text.test.mjs` (in `pnpm test`); it
  prints only the rules whose total rose and their counts, never a path or the text.
- `tools/public-text-allow.json` holds `allow` entries (`path` glob, `rule` or `*`, `reason`) and `baseline`, one total
  per rule and nothing else. A rule whose total is above its baseline fails; at or below passes.
- An `allow` entry needs a reason, and the reason must say why the text is not a disclosure. It is reviewed like code.
  The files that describe these rules are exempt by explicit entries, reason "describes the lint rules".
- `node tools/public-text.mjs --baseline` rewrites the totals. It refuses to raise one: a baseline only falls. Lowering it
  is allowed and never required.
- `--list [--rule a,b] [--path <prefix>]` prints `file:line rule` for each hit, to find the text to rewrite. Run it
  locally only; never in CI, never committed or posted.
- T-1575, T-1581 and T-1576 rewrite the existing hits and bring the baseline to zero.
- The lint and the scrub change `main` from now on. Every earlier commit keeps its text: it stays readable through the
  commit history, old PR diffs, forks, clones and any archive that already copied it. Treat what was pushed as
  disclosed and close a disclosed exposure instead of relying on its text being gone; no history rewrite, no force push.

## Already published

- History, old logs and old comments keep what they hold. Removing text from `main` stops new copies, not old
  ones.
- Treat anything pushed as disclosed. Close a disclosed exposure; do not rely on its text being gone.
- No history rewrite and no force push: it breaks open branches and does not reach forks or clones.
- Old runs and bot comments can be deleted (T-1570 gives the steps).
