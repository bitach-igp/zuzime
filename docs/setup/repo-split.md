# Repository split map

This repository stays public. A second, private repository holds infrastructure, deploy and release tooling, operating
docs and the desktop handoff. This page says where a path lives, what each repository runs, and the order the split is
carried out in. Its rules sit on top of `docs/setup/public-repo.md`, which still governs everything written here.

This page describes the split once it is complete. Three rules apply earlier, each from its own start:

- The hold on infrastructure pull requests (section "Infrastructure changes during the cutover") starts when this page
  merges, which is stricter than starting at T-1604: AGENTS.md carries it from that merge, so an infrastructure pull
  request waits for the owner's "plan read" from then on. Until the owner reports T-1604 step 2 done, agents leave such
  a pull request a draft with its card not marked done, so the hourly desktop checker (which merges only a card marked
  done) has nothing of that kind to merge. In that step the owner confirms the checker never merges such a branch without
  "plan read", or turns its automatic merges off.
- The rule against adding a path the private repository owns starts at T-1587 (the freeze). Until then new runbooks,
  infrastructure and operating docs are added here as before.
- Desktop requests keep going to this repository's `handoff/desktop/` until T-1600, which pauses new desktop steps until
  T-1601 sends them to the private repository (section "Desktop handoff").

Everything else here, the private repository included, is a plan until its card has merged.

The private repository's name is not fixed. Every card and every doc writes it as `<private-repo>`, and
`tools/repo-split-doc.test.mjs` fails a tracked file that names another repository in its place. Do not write the real
name in a file, a commit message, a PR or a handoff request.

## What lives where

A path belongs to the row that names it, or to the row of the directory above it. A new file that no row covers (a new
top-level path, a new workflow, a new root file, a new file under `docs/` or `.github/`) needs a row, and the test
refuses the change until it has one.

| Path | Repository | Note |
|---|---|---|
| `apps/` `packages/` `contracts/` `db/` `config/` | Public | Product code, the API contract, migrations and the flag registry (`config/flags.json`). |
| `specs/requirements.md` `specs/tasks/` | Public | Requirements and the public cards. |
| `tools/` | Public | Everything under it except the deploy tooling in the private rows. `tools/smoke`, `tools/migrate`, `tools/loadtest` and `tools/cards` stay. |
| `docs/adr/` `docs/vendors/` `docs/constitution.md` `docs/ops/autopilot-log.md` `docs/ops/autopilot-log/` | Public | Decisions, vendor notes, the constitution snapshot and this repository's autopilot log (frozen file and one file per card). |
| `docs/setup/demo.md` `docs/setup/dev-box.md` `docs/setup/screenshots.md` `docs/setup/sandbox-contracts.md` `docs/setup/store-review-notes.md` `docs/setup/mobile-release.md` `docs/setup/public-repo.md` `docs/setup/repo-split.md` | Public | The setup pages that describe public code or public rules. |
| `.claude/` `.agents/` | Public | Agent skills, commands, reviewers and the skills lock. |
| `.github/security/` | Public | The image scan gate's ignore list: the public build's scan gate reads it, so it stays with the build. |
| `.github/workflows/ci.yml` `.github/workflows/release.yml` `.github/workflows/sandbox-contract.yml` `.github/workflows/mobile-build.yml` | Public | `release.yml` builds, scans, pushes and records images and does nothing else (T-1597). `mobile-build.yml`'s production profile keeps the `mobile-prod` environment's reviewers. |
| `AGENTS.md` `CLAUDE.md` `README.md` `LICENSE` `.dockerignore` `.editorconfig` `.env.example` `.gitattributes` `.gitignore` `.spectral.yaml` `eslint.config.js` `package.json` `pnpm-lock.yaml` `pnpm-workspace.yaml` `tsconfig.base.json` `turbo.json` | Public | The root documents and the root build, lint and ignore configuration. |
| `infra/` | Private | All Terraform, with the node tests that read only it. |
| `.github/workflows/deploy.yml` `.github/workflows/deploy-web.yml` `.github/workflows/terraform-plan.yml` `.github/workflows/preview.yml` `.github/workflows/preview-app.yml` `.github/workflows/loadtest.yml` | Private | The deploy, site, plan, preview and load-test workflows. The new `stage.yml` is private from the start. |
| `tools/release/deploy/` `tools/release/prod/` `tools/runner/` | Private | Deploy and prod pipeline scripts and the runner setup, with the node tests that read only these files. |
| `docs/ops/` `docs/runbooks/` `docs/security/` `docs/bank-review/` `review/` | Private | Operating docs, runbooks, security docs, bank review material and review records. `docs/ops/autopilot-log.md` and `docs/ops/autopilot-log/` are the only public pages under `docs/ops/`. |
| `docs/setup/bootstrap.md` `docs/setup/database.md` `docs/setup/deploy.md` `docs/setup/domain.md` `docs/setup/notify-aws.md` `docs/setup/prod-access.md` `docs/setup/prod-legacy.md` `docs/setup/prod-pipeline.md` `docs/setup/release.md` `docs/setup/secrets.md` `docs/setup/self-hosted-runner.md` | Private | The setup pages for infrastructure, deploys and operations. |
| New desktop handoff requests, private cards | Private | From T-1601 (requests) and once the private repository exists (cards): created in `<private-repo>` (sections "Desktop handoff" and "Cards across two repositories"); no path in this repository. |
| `handoff/` | Archive | Public and read-only from the cutover, as it stands when T-1600 merges. |

Where two rows cover a path, the most specific row wins: the longest path prefix. `tools/` is Public except the three
paths the private rows name, and `docs/ops/` is Private except `docs/ops/autopilot-log.md` and `docs/ops/autopilot-log/`. The test lists these
overlaps and fails a new one.

Moved paths are copied by T-1586 and removed from this repository by T-1598, T-1599 and T-1600. Until then both copies
exist, and T-1587 stops the public copy from drifting. A removed path stays in this repository's git history, forks and
clones: removal stops new copies and is not redaction (see "Already published" in `docs/setup/public-repo.md`).

## How the private repository reads public code

A private job checks out `bitach-igp/zuzime` with `actions/checkout`, at a full 40-hex commit, into a directory named
`public/`. It uses the job's own token: this repository is public, so no cross-repository credential exists.

```yaml
- uses: actions/checkout@<pinned>
  with:
    repository: bitach-igp/zuzime
    ref: <40-hex commit>
    path: public
```

- Continuous checks use the commit in the private repository's `public-ref.json`.
- A deploy uses the release commit. It is accepted only when it came from a push or dispatch run of `release.yml` in
  this repository, is on `main`, and has its release record (T-1592).
- Never a branch name. A branch moves between the check and the use; a commit does not.

The runtime contract has a public half: `contracts/runtime-config/` (T-1589) holds, as sorted JSON, the configuration keys
each process requires or accepts (`api.json`, `worker.json`, `admin.json`) and the metrics the apps emit with their
dimensions (`metrics.json`), generated from the config schemas and `METRIC_DEFS`. It carries key and metric names only,
never a value. The private repository checks its Terraform against these files at the commit it deploys (T-1590). A test
in `apps/api` and one in `apps/admin` fail when a schema or a metric changes without the manifest; regenerate with
`UPDATE_RUNTIME_MANIFEST=1 pnpm --filter @zuz/api test runtime-config-manifest` and the same with `@zuz/admin`.

## Images and releases

This repository's `release.yml` builds, scans, pushes and records the images for a commit on `main`. It runs as the
release role, which trusts that file on `main` alone; that trust is unchanged by the split.

The private `stage.yml`:

1. deploys a recorded release to staging when a person starts it (no schedule until launch day, T-1608);
2. proposes the same release to the AWS prod pipeline;
3. refreshes the standing preview.

Production approval stays a person in the AWS pipeline. No workflow in either repository approves it.

## Cards across two repositories

The rules below apply once the private repository exists (T-1585); until then every card is public.

- Public cards stay here, in `specs/tasks/`. The split's own cards are indexed here.
- Private work is carded in the private repository's `specs/tasks/`, with ids in the block T-8000 to T-8999, so the two
  folders never collide.
- A private card may be `after` a public card. A public card is never `after` a private card and never names one.
- `tools/cards/graph.mjs` in the private repository reads both card folders (T-1601). `pnpm trace` stays public.
- Each repository has its own `docs/ops/autopilot-log/` directory.
- The same autopilot GitHub App works both repositories.
- The private-side work of a split card is done in the private repository, with the card id in the commit message.

## Desktop handoff

Until T-1600 merges, requests go to this repository's `handoff/desktop/`, as AGENTS.md says now. The private repository
does not exist before T-1585, and nothing moves before the seed (T-1586). After that the cards run in this order:

- T-1600: this repository's `handoff/` becomes a read-only archive (a test pins its file list) and its README says new
  requests go to the private repository. The same card adds one sentence to AGENTS.md: start no card that needs a
  desktop step until the agent rules are rewritten. A request already in flight is finished before T-1600 merges, so
  between T-1600 and T-1601 no desktop step starts.
- T-1601: before it merges, the owner checks that the desktop checker can watch two repositories (this one and the
  private one). If it cannot, the owner stops and tells the main session, and no request is sent to the private
  repository until it can. Once the owner has verified this and set the checker to watch both, AGENTS.md and the agent
  skills send new requests to the private repository's `handoff/desktop/`, and the merge gate reads their results from
  the private `handoff/done/`.
- T-1603 (owner, step 4): the checker stops watching this repository's archive and serves the private repository alone.

From T-1601 a request carries two extra lines beyond the format in `handoff/README.md`:

- `Repo:` public or private;
- `Commit:` the 40-hex commit the request applies to.

No new public test reads a handoff result.

## Private repository settings

Which GitHub settings the private repository uses, and why, is in the private security doc. Only mechanics are here:

- its workflows read repository secrets (T-1596);
- its OIDC trust is T-1591's;
- the autopilot merges there as it does here (T-1601);
- production keeps its human approval in AWS, and mobile production builds keep theirs in this repository.

## Actions minutes

Public jobs run on GitHub-hosted runners, which cost nothing on a public repository. The private repository runs only
what needs private code or an AWS credential:

- its credential-free CI runs on the self-hosted runner, which serves only the private repository and holds no
  credential;
- jobs that mint an OIDC token run on GitHub-hosted runners.

The budget is the organization's included private minutes, shared by every private repository of the organization,
plus a budget that stops usage at the cap (T-1585). The figures are in the private doc. The table is an estimate, per
month:

| Private job | Each (billed min) | Typical | Heavy month |
|---|---|---|---|
| stage chain (guard, resolve, contract, deploy, handoff, preview refresh), by hand | 17 to 20 | 12 runs, 204 | 30 runs, 600 |
| plan check on private infra pull requests | 2 | 100 runs, 200 | 200 runs, 400 |
| per-PR preview on request (build, push, apply, scans) | 13 | 8 runs, 104 | 20 runs, 260 |
| preview sweep (weekly) | 1 | 4 | 4 |
| site publish, load test (by hand) | 3, 7 | 26 | 50 |
| private CI, self-hosted | 0 | 0 | 0 |
| private CI fallback on GitHub-hosted while the runner is down (main only) | about 25 | 0 | 10 runs, 250 |
| **total** | | **538** | **1,564** |

From launch day the stage schedule (T-1608) adds about 44 runs, about 750 minutes.

When the budget stops usage, GitHub starts no new job, and a running job may be stopped too. So the stage chain's guard
(T-1609) refuses to start a deploy when its estimate of this month's minutes is near the cap, and refuses when it cannot
make the estimate. The guard sees only the private repository's job timings, not the organization's bill, and the plan,
preview and site workflows are not guarded. If an apply is cut off anyway, the deploy can be re-run.

## Infrastructure changes during the cutover

The hold runs from the merge of this page until T-1605 step 6 (the first green private plan, after the plan role's
private trust is applied in T-1596). That is stricter than starting at T-1604, which is the owner's own set of steps
for the hold (the public plan check paused, old plan comments deleted) and follows right after this merge. In the window
an infrastructure pull request in either repository is held. That is any pull request that changes a file under
`infra/`, including `.terraform.lock.hcl`, build specs, scripts and any policy or template a module reads.
Until the owner reports T-1604 step 2 done, agents also keep such a pull request a draft with its card not marked done.

A held pull request merges only after the owner has run its plan by hand (T-1604 step 2 says how) and written
"plan read" on the pull request, with no plan text.

- Exception: a pull request whose only changes under `infra/` are `.md` files may be released by the owner writing
  "plan read" after reading the diff, without running a plan.
- The owner runs a plan only for a pull request from a branch of the same repository opened by someone with write
  access, never from a fork.
- The owner reads the diff first for new external data sources, providers, modules or files they read.
- The plan runs in a shell whose only AWS identity is the read-only plan role: in the AWS console, switch role to the
  plan role before opening CloudShell (CloudShell always carries the console identity, even after an assume-role inside
  it), or in a local terminal with no other AWS profile or credential configured. Never an administrator session.
- If the switch into the plan role is refused, no plan is run and the pull request stays held: the plan role's trust is
  not widened and no other role is used.
- The seed pull request of T-1586 adds all of `infra/` to the private repository, so it is held the same way: the owner
  reads its diff, runs its plan and writes "plan read".
- The split's own cards that change Terraform in that window (T-1591, T-1602) follow the same rule. The owner's applies
  of them (T-1596, T-1605) read their plans anyway.

## Cutover order

Every card of the split, once each, in the order they run. Owner cards are marked. The hold of the previous section is
marked where it starts and where it ends.

1. T-1584 (the hold starts when it merges): this map.
2. T-1604 (owner; the hold's own steps): pause the public plan check, hold infrastructure pull requests, tidy old plan comments, take the runner off this repository.
3. T-1585 (owner): create the private repository, move the runner.
4. T-1586: seed the private repository at one pinned public commit.
5. T-1587: freeze the moved paths here.
6. T-1588: private CI.
7. T-1589: the runtime contract manifest.
8. T-1590: the private runtime contract check.
9. T-1591: OIDC trust code for the private repository.
10. T-1592: stage chain, first half.
11. T-1593: private plan check and standing preview.
12. T-1606: stage chain, second half.
13. T-1609: the minutes guard.
14. T-1594: per-pull-request previews.
15. T-1611: the weekly preview sweep.
16. T-1595: site publish and load test.
17. T-1602: the prod pipeline builds from the private repository.
18. T-1596 (owner): secrets, trust apply, pause automatic public releases.
19. T-1597: the public `release.yml` builds, scans, pushes and records only.
20. T-1610: the public log scan.
21. T-1605 (owner; the hold ends at its step 6): first private deploy, proven end to end.
22. T-1598: public removal, workflows and deploy tooling.
23. T-1599: public removal, infrastructure.
24. T-1600: public removal, docs and the handoff archive.
25. T-1601 (an owner check of the desktop checker comes first): agent rules for two repositories.
26. T-1607: private cleanup after the cutover.
27. T-1603 (owner): finish the split.
28. T-1608 (owner; on launch day): turn on the stage schedule.

## Owner steps

The plain steps are in each card:

- T-1604: now. Pause the public plan check, hold infrastructure pull requests, delete old plan comments, take the runner
  off this repository.
- T-1585: create the private repository, move the runner.
- T-1596: secrets, trust apply.
- T-1597: two secrets before it is built (the card waits for them).
- T-1605: prod pipeline apply, first private deploy.
- T-1598: turn the trust switch off after its merge.
- T-1603: finish, including deleting old logs of the moved workflows and stopping the desktop checker from watching this repository.
- The owner's checks on the desktop checker: that it never merges an infrastructure branch without "plan read", or else its automatic merges are off (T-1604 step 2), and that it can watch two repositories (before T-1601 merges).
- T-1608: launch day.
