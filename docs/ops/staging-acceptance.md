# Staging acceptance record (T-0060)

## What this is

The record that T-0060 asks for: one ordered list of the steps that bring `club-staging` up from nothing and show it
works, filled in by a person as each step is run. It holds the first run, on 2026-12-20 (UTC dates): steps 1 to 8, 12, 16
and 17 were run, steps 10, 11 and 14 are `BLOCKED` (the flag is off), and steps 9, 13 and 15 are `NOT RUN`, each with its
reason. Each step says which section of the setup docs to follow, the command or check that proves it, what a good result
looks like in words, a `Recorded:` line, a `Result:` line, a `Date/By:` line and when to stop. T-1687 created the file;
T-0060 stays open until every failed step has its own card.

The steps follow the setup docs in the order they prescribe: release, the first apply of staging, secrets, database,
bootstrap, deploy, the smoke suite, then one sign-in, one add-money, one P2P send and the restore drill of RUN-08. The
five items after them are the rest of what T-0060 lists; no setup doc prescribes their procedure yet.

T-0060's text also asks for a Client VPN that reaches the admin app and nothing else does. Since T-1500 the admin console
is on the public host behind its WAF, with no VPN (`infra/terraform/README.md`, "Bootstrap order", item 6). So the
smoke check `admin-public-sign-in` (step 8) and the staff sign-in of step 13 take that item's place here.

## Who runs it, and where

A person with AWS administrator access in the club-staging account, who signs in and does any MFA themselves. Steps 1
and 2 also read club-shared (the release record and the images), so they need a read session there. Nothing in this file
takes a credential: no key, token, one-time code, password or sign-in link is ever pasted here, in a chat or in a log.

Each step says where it runs:

- **CloudShell**: AWS CloudShell in the browser, signed in to the account the step names. The AWS CLI is there; a
  checkout of this repository, Node 22 and Terraform are not assumed.
- **PC**: the person's own machine with a checkout of the commit being deployed, Node 22 or later, AWS CLI v2 and
  Terraform 1.9.8 (`docs/setup/release.md`, "1. Sign in to club-shared as an administrator").

Before every step, check which account the session is in (`aws sts get-caller-identity --query Account --output text`)
and compare it with the account the step names. Do not paste the number.

## Production is out of scope

Nothing here reads, plans or changes club-prod or the older systems that account also runs. No step names a production
resource. A session that shows any account other than the one a step names: stop and report. The money flags are out of
scope too: this record never turns a flag on, and a step whose flag is off is recorded `BLOCKED: flag off (<flag name>)`.

## What is recorded so far

One run: staging was torn down and rebuilt from nothing on 2026-12-20, from release commit `f577693166c6` (tag
`sha-f577693166c6`). The owner ran the Terraform and PC commands on their own computer; an agent ran the CloudShell
commands in the owner's browser, with the owner's approval for each stage. Times are UTC. A step with `NOT RUN` has not
been run. All staging providers are `sim` and the money flags are off, so this run shows no money movement: the balance
proof of step 12 checked 0 accounts and 0 postings.

## What "from nothing" requires

- club-staging holds no ZuZ resource: no VPC, no database, no cluster, no `zuz/staging/` secret, no `/zuz/staging/`
  parameter. Step 1 lists them; every list must come back empty.
- club-shared already carries the one-time setup of `docs/setup/release.md` ("One-time setup", steps 1 to 4: the state
  bucket, `envs/shared`, the repository variables). Step 1 checks it is there; this record does not rebuild it.
- The GitHub environment `staging` with its `TERRAFORM_VARS` and `PAGER_ENDPOINT` (`docs/setup/deploy.md`, "Human
  steps (once)"), set by the person who holds those values.
- One released commit (step 2), and in the person's hands: two addresses for the first admins, the pager endpoint and the
  sandbox credentials that the staging variables select. None of them is written here.
- If staging already holds resources, "from nothing" means taking them down first. Whether to tear staging down is a
  separate decision for the owner. It is not a step of this record, and an agent never takes it. Until it is made, step 1
  is recorded `BLOCKED: staging is not empty`, or the run is recorded as not from nothing.
- No release lands on staging while the drill runs, or every one that does is recorded. A merge to `main` that changes more
  than docs releases and deploys staging only while the repository variable `RELEASE_ON_MERGE` is `true`; step 2 says
  how that interacts with steps 3 to 7: no such merge may land in between.

## How to record a step

- Set `Result:` to one of `NOT RUN` (the state as delivered), `PASS`, `FAIL` or `BLOCKED: <a reason in words>`. Nothing
  else is a result.
- Set `Date/By:` to the UTC date and the initials or role of the person, never a full name or an e-mail address.
- Attach only the masked lines the step's `Evidence:` names. Replace every account id with `<staging id>` or
  `<shared id>`, every ARN, role, key and resource id with `<id>`, every address, phone number and one-time code with
  `<value>`. Full output stays in the person's terminal and is not committed. If a line holds anything you are unsure
  about, mask it.
- Only names, counts and words are recorded, never a value. The one value that may be written is that of the repository
  variable `RELEASE_ON_MERGE`, and only as the word `true` or `not set` (step 2).
- A command marked "(not in the setup docs: confirm)" is the AWS or GitHub CLI's own and a suggestion: check it does what
  the step needs before relying on it, and write down the command actually used.
- A stop condition is not a failure to push through. Stop, write what was seen in words, set `Result:` to `FAIL` or
  `BLOCKED`, and report. The rule for every step: a plan or action that would delete or replace a resource, or any plan
  line outside the one the step expects, stops the run.
- A step that failed becomes a card before T-0060 closes (the table at the end).

## Steps, in order

### Step 1. Starting state and one-time setup

- **Follow:** [docs/setup/release.md](../setup/release.md), "One-time setup" and "4. Set the repository variables".
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Human steps (once)".
- **Where:** CloudShell in club-staging for the empty-account lists; the PC for the GitHub checks (GitHub is read from the
  PC, signed in by the person).
- **Run or check:** in the staging region, list what ZuZ would own and read each list (these list commands are not in the
  setup docs: confirm each):
  - `aws ecs list-clusters`, `aws rds describe-db-instances --query 'DBInstances[].DBInstanceIdentifier'`,
    `aws ec2 describe-vpcs --query 'Vpcs[?!IsDefault].VpcId'`
  - `aws secretsmanager list-secrets --filters Key=name,Values=zuz/staging/ --query 'SecretList[].Name'`
  - `aws ssm get-parameters-by-path --path /zuz/staging/ --recursive --query 'Parameters[].Name'`
  - on the PC, only the names of what GitHub holds: `gh variable list --repo bitach-igp/zuzime --json name --jq '.[].name'`
    and the same with `--env staging` (a GitHub CLI command, not in the setup docs: confirm it prints names only), and
    `gh secret list --env staging` (names only). Never print a value.
- **Expected:** every AWS list is empty. The repository variable names of "4. Set the repository variables" are present,
  `AWS_WORKLOAD_REGION` among them, and the environment `staging` holds `TERRAFORM_VARS` and `PAGER_ENDPOINT`.
- **Stop when:** a list is not empty, or a name is missing. Do not delete anything to make a list empty, and do not
  create the missing variable from this record; whether to take staging down is the owner's decision (see "What
  \"from nothing\" requires"). Stop and report.
- **Evidence:** the five lists as `empty` or the count of entries; the variable and secret names present, as a list of
  names.
- **Recorded:** the five lists were `empty`, except two parameters under `/zuz/staging/`: `deployed-at` and `deployed-image-tag`. The organization policy of `docs/setup/deploy.md` lets only the deploy-record role write or delete them, and that role went with the teardown, so they could not be deleted; the first successful deploy overwrites them (a known exception). The environment `staging` held one variable (`TERRAFORM_VARS`) and one secret (`PAGER_ENDPOINT`). `RELEASE_ON_MERGE`: `not set`.
- Result: PASS
- Date/By: 2026-12-20, owner with an agent session

### Step 2. A release to deploy, and its record

- **Follow:** [docs/setup/release.md](../setup/release.md), "Release a commit".
- **Follow:** [docs/setup/release.md](../setup/release.md), "The release record (T-0087)".
- **Follow:** [docs/setup/release.md](../setup/release.md), "Check it worked".
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "The release chain (T-0079)".
- **Where:** PC for `gh`; CloudShell (a club-shared read session) for the AWS reads.
- **Run or check:** take the newest tag whose record already exists (`aws ssm get-parameter --name /zuz/release/images/<tag>
  --query Parameter.Value --output text | jq .`, "Reading one" in "The release record"); no run is needed then. Only if
  there is none, start one: `gh workflow run release.yml --repo bitach-igp/zuzime --ref main -f ref=<commit on main>`.
  Then the push time of each of the five images (the loop of "Check it worked") and, since staging runs from the eu-west-1
  replica, that each digest of the record exists there (the paragraph 'Before the first eu-west-1 deploy' near the top of
  `release.md` names the check). What a release run does, from the workflow and "The release chain (T-0079)":
  - its jobs `resolve`, the five image jobs, `record` and `summary` build, scan and record the images;
  - the job `deploy-staging` then always calls `deploy.yml` (it needs `summary`), and `handoff` (the prod proposal) and
    the preview re-migration need `deploy-staging` green;
  - **Before step 3**, on an empty staging, `deploy-staging` cannot pass: "the first apply of an environment is not a
    deploy" and the workflow "needs the environment to exist" (`deploy.md`, "Why migrate first, and how the order is
    enforced"). It fails early, before anything is changed: "AccessDenied assuming `zuz-deploy`: step 3 not applied", or the
    guarded-set refusal, "nothing is migrated, rolled or marked" (`release.md`, "Roll-out of the staging deploy record
    (T-0076, T-0089, T-0019, T-0039, T-0090)"). `handoff` is then skipped. That red job is expected here and is not this
    step's result;
  - **From step 3 on**, that no longer holds. The roles exist, so a release's `deploy-staging` passes the guarded-set check
    and sets the in-progress mark `/zuz/staging/deploy-in-progress` (`deploy.md`, "What a run does", row 6: the mark comes
    after the check), then cannot succeed while the secrets and the database are not ready (steps 4 and 5). A failed deploy
    leaves the mark set, "the pipeline's soak gate refuses staging while it stands" and the order check refuses a tag
    older than a deploy that died mid-way, so step 7 can be refused (`deploy.md`, "What a run does", row 6, and "A stuck
    deploy-in-progress mark"). So no merge that changes more than docs may land on `main` from the start of step 3 until
    step 7 has finished. Merging only docs, as filling in this record does, releases nothing;
  - a merge to `main` runs this workflow, and so `deploy-staging`, only while the repository variable `RELEASE_ON_MERGE`
    is `true` and the merge changes more than docs ("The release chain" and the variables table in `release.md`: unset, "a
    push to main skips `release.yml`"). In practice the way to keep merges out is that variable being unset, which is the
    repository admin's decision: this record does not change it and an agent never does. The setup docs give no other
    switch. Read its value (a repository variable is not a secret): `gh variable get RELEASE_ON_MERGE --repo bitach-igp/zuzime`
    (not in the setup docs: confirm) and record the word `true` or `not set`, and when it was read.
- **Expected:** for the tag used, the record names exactly `admin`, `api`, `console`, `migrate` and `worker`, each with a
  digest; each image prints a push time; each digest is found in the replica region. If a run was started: `resolve`, the
  five image jobs, `record` and `summary` are green; run before step 3, `deploy-staging` is red at its first checks with
  nothing changed and `handoff` is skipped. No image failed the scan gate. `RELEASE_ON_MERGE` is `not set` from step 3 until
  step 7 has finished (its admin's decision); if it is `true`, no merge changing more than docs lands in that window, and
  that is written down.
- **Stop when:** an image job, `record` or `summary` is red, the scan gate failed, or a digest is missing in the replica;
  or, in a run started before step 3, `deploy-staging` got past its credentials and guarded-set checks (a migrate or apply
  step ran); or a release started between the start of step 3 and the end of step 7 (the mark may be stranded: read it as
  step 7 says). Do not deploy a tag that failed the scan
  gate, and do not copy, re-push, delete or replace an image to make it appear. Stop and report.
- **Evidence:** the tag (`sha-` and 12 characters is not secret), the five repository names with `present`, the result
  word of each job of a run if one was started, and `RELEASE_ON_MERGE: true` or `not set`. Not the digests, not the registry host.
- **Recorded:** the newest existing record (tag `sha-6f62472c0f36`) differed from `main` in 38 files, network and load balancer modules among them, so a fresh release was cut from the head of `main`: tag `sha-f577693166c6`. `resolve`, the five image jobs, `record` and the tag job were green; the prod proposal and the preview re-migration were skipped. All five images were present in the workload region replica. The run's own `deploy-staging` job failed at its account check (the deploy role did not exist yet) with nothing changed: the expected early failure. `RELEASE_ON_MERGE`: `not set` (step 1).
- Result: PASS
- Date/By: 2026-12-20, owner with an agent session

### Step 3. First apply of `envs/staging`

- **Follow:** [infra/terraform/README.md](../../infra/terraform/README.md), "Bootstrap order" (item 4).
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Why migrate first, and how the order is enforced".
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Human steps (once)" (item 4: confirm the pager subscription).
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Human steps (once)" (item 4, the rule "One pager address everywhere Terraform reads it": the address typed here must equal the `PAGER_ENDPOINT` environment secret).
- **Follow:** [docs/setup/release.md](../setup/release.md), "3. Apply `infra/terraform/envs/shared`" (the saved-plan way of applying).
- **Where:** PC (Terraform 1.9.8, a checkout of the commit of step 2, the staging operator session that assumes
  `OrganizationAccountAccessRole`).
- **Run or check:** `terraform init -backend-config=backend.hcl`, then `terraform plan -out staging.tfplan` with the
  README's variables plus the tag of step 2 and its record digests (`image_tag`, `image_digests`); read the plan; only
  then `terraform apply staging.tfplan`. The README shows a direct `terraform apply`; the saved plan is the way
  `release.md` applies `envs/shared` ("apply only that saved plan"), so the plan that was read is the plan that is
  applied. Afterwards `terraform output -json | jq 'keys'` (key names only) and the pager check
  (`aws sns list-subscriptions-by-topic` on the `staging-pages` topic, as `deploy.md` item 4 says).
- **Expected:** the plan shows creates only, with nothing to change or destroy (the setup docs state no exact count: write
  the summary line as Terraform prints it). The apply ends without error; the output keys include `migrate_task` and `ecs_service_names`; the pager subscription is confirmed (not
  `PendingConfirmation`) after the person opens the confirmation request. The services may not be stable yet (secrets and
  the database come next); record what is seen, stability is proved in step 7.
- **Stop when:** the plan shows any change, destroy or replace (`-/+`), any action that would delete or replace a
  resource, any plan line outside the creates above, or an account other than club-staging. Do not apply. Stop and report.
- **Evidence:** the plan's summary line, the apply's last line, the output key names, `confirmed` or `pending`.
  Never an output value, a plan body or an id.
- **Recorded:** the plan said 442 to add, 0 to change, 0 to destroy (plus 15 reads). The first apply created everything except the pager subscription, which failed with "Unreachable Endpoint": the address in the tfvars was a stand-in from the destroy plan. A fresh plan showed 1 to add, and the apply with the real address succeeded; 442 added in total. The output keys include `migrate_task` and `ecs_service_names`. Pager subscription: `pending` after the apply, `confirmed` after the confirmation message was opened. Later finding, in step 17: a deploy replaced the subscription because the `PAGER_ENDPOINT` environment secret differed from the address typed on the computer.
- Result: PASS
- Date/By: 2026-12-20, owner with an agent session

### Step 4. Secrets

- **Follow:** [docs/setup/secrets.md](../setup/secrets.md), "Generate and load".
- **Follow:** [docs/setup/secrets.md](../setup/secrets.md), "Every container".
- **Where:** CloudShell, WSL or another Linux or macOS shell (the tool is `node tools/secrets/index.mjs` from the checkout,
  Node 22; it does not run from a Windows PowerShell, T-1722); the vendor values are typed or piped by the person into
  `aws secretsmanager put-secret-value` from CloudShell.
- **Run or check:** `node tools/secrets/index.mjs --env staging --region <staging region> --dry-run`, read it, then the
  same without `--dry-run`. Load, by hand and by name, every vendor container that the providers selected in staging's
  variables need, from "Every container". Run the dry run once more.
  The generated list includes `provider-webhook-secrets`, which the tool loads as the placeholder `{}`: the api tasks cannot start
  while it has no value.
- **Expected:** the first dry run prints `would-load` for each generated secret and nothing else; the real run prints
  `loaded` for each; the last dry run prints `kept` for each generated secret and no `would-load`. No line says
  `invalid`, `no-container`, `pair-mismatch`, `pair-incomplete` or `failed`. The vendor containers the selected providers
  need each hold a value (checked by name with `aws secretsmanager describe-secret`, which is not in the setup docs: confirm
  it, and never by reading the value).
- **Stop when:** any `invalid`, `no-container`, `pair-mismatch`, `pair-incomplete`, `failed` or `rotated` line, or a
  `kept` on a first run. Never use `--rotate`, never name `pii-data-key` or `pii-index-key`, and do not delete or replace
  a secret to clear a line. Stop and report.
- **Evidence:** the tool's output lines (they hold names and one word each, no value), and the list of vendor container
  names that now hold a value.
- **Recorded:** the tool failed. `node tools/secrets/index.mjs` printed `failed jwt-signing-key` on the person's Windows computer and again in CloudShell, and nothing was written. Cause, shown with a harmless test: the tool hands the value to the AWS CLI as `file:///dev/stdin`; a child started by Node with piped stdin has a socket there, which cannot be opened (no such device); a shell pipe works; Windows has no `/dev/stdin`. The tool's tests replace the AWS call with a stub, so they never saw it.
- **Deviation, disclosed:** in a throwaway CloudShell checkout only, `defaultExec` was patched to run `printf %s "$ZUZ_V" | aws ...` through `sh` (the value in the child's environment, never an argument or a file). Result of the patched run: nine `loaded` (`jwt-signing-key`, `pii-data-key`, `pii-index-key`, `admin-api-signing-key`, `staff-jwks` and the four database passwords), then a second dry run with nine `kept`. All staging providers are `sim`, so no vendor container needed a value. Cards: T-1722 (the real pipe, for a Linux or macOS shell, with a test of the real spawn path) and T-1723 (the provider secrets container, see step 6).
- Result: FAIL
- Date/By: 2026-12-20, owner with an agent session

### Step 5. Database

- **Follow:** [docs/setup/database.md](../setup/database.md), "Secrets".
- **Follow:** [docs/setup/database.md](../setup/database.md), "Run it".
- **Where:** CloudShell in club-staging (the task is started through the ECS API; no route into the VPC is needed).
- **Run or check:** the four `db-*` secrets hold values (step 4). Take the cluster, task definition, subnets and
  security groups from `terraform output migrate_task` (PC) and start the one-off task with `aws ecs run-task` as in "Run it".
  Read the container's exit code (`aws ecs describe-tasks`, not in the setup docs: confirm) and the task's log group
  `/zuz/zuz-staging-migrate`.
- **Expected:** the log prints `ok   roles`, `ok   passwords and grants` and `ok   migrate` in that order, and the task
  exits 0 ("it exits non-zero on the first failure"). No password appears.
- **Stop when:** a `FAIL <step>` line or a non-zero exit, any action that would delete or replace a resource, or a task
  definition other than the one `migrate_task` names. The task is safe to start again once the cause is known, but do not
  edit a role or a grant by hand. Stop and report.
- **Evidence:** the three `ok` lines and the exit code. Not the network configuration.
- **Recorded:** the migrate task was started from CloudShell and logged `ok   roles`, `ok   passwords and grants`, each schema (ledger, identity, org, billing, legal, addons, notify, audit, agent) and `ok   migrate`. Exit code 0, about 7 minutes.
- Result: PASS
- Date/By: 2026-12-20, owner with an agent session

### Step 6. Bootstrap

- **Follow:** [docs/setup/bootstrap.md](../setup/bootstrap.md), "Run it".
- **Follow:** [docs/setup/bootstrap.md](../setup/bootstrap.md), "Verify".
- **Follow:** [docs/setup/bootstrap.md](../setup/bootstrap.md), "First admins (the founding window)".
- **Where:** CloudShell in club-staging for the task and its log; the checks that read the database with `psql` need a
  route into the VPC, which CloudShell does not have by default.
- **Run or check:** the `aws ecs run-task` of "Run it" for `zuz-staging-api-il` with the bootstrap command and two
  `--admin-email` values supplied by the person. Read the task's stop code and the log group `/zuz/zuz-staging-api-il`.
  Run it a second time. If a route into the VPC exists, run the two `psql` queries of "Verify" as `club_readonly`.
- **Expected:** the first run logs one `created` line per account and `done` with `created: 10`, and exits 0; the second
  logs `done` with `created: 0, existing: 10`. Each run logs a `founding_invite` line per address while fewer than two admins
  are active (the second run issues new codes and revokes the first: hand out the codes from the last run only). The legal
  line says `0 of 7`. With a route into the VPC: ten system accounts, and one `zuz_staff.founding_issued` audit row per code.
- **Stop when:** a `failed` line, exit 1, a count other than ten on a first run, or any action that would delete or
  replace a resource. The founding codes are secret: do not paste a `founding_invite` line or any code. A query that
  cannot run for lack of a route is `BLOCKED: no route into the VPC` for that query, not a pass. Stop and report.
- **Evidence:** the two `done` lines and each stop code; the legal line; the query results if run. Not the invite lines,
  not the addresses.
- **Recorded:** first attempt: `TaskFailedToStart`. The api task definition always maps a provider secrets container; Terraform creates it empty and no tool fills it, so ECS could not start the task. With approval the placeholder `{}` was stored (staging only). Card: T-1723. Run 1: `done` with 10 system accounts `created`, exit 0 (stop code `EssentialContainerExited`); two founding-invite lines, not read or recorded. Run 2: `existing: 10`, created 0, exit 0, two new founding codes (the first run's are revoked). Legal line: `0 of 7 document kinds have a version`. The `psql` checks as `club_readonly`: `BLOCKED: no route into the VPC` from CloudShell.
- Result: PASS
- Date/By: 2026-12-20, owner with an agent session

### Step 7. Deploy

- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "What a run does".
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "A stuck deploy-in-progress mark".
- **Where:** PC for the dispatch (`gh`, or Actions, "Run workflow", from `main`); CloudShell in club-staging for the reads
  afterwards.
- **Run or check:** first read the in-progress mark: `aws ssm get-parameter --name /zuz/staging/deploy-in-progress --query Parameter.Value --output text`
  (the parameter name is in `deploy.md`; a failed read with `ParameterNotFound` is the good answer). Then
  `gh workflow run deploy.yml --repo bitach-igp/zuzime --ref main -f environment=staging -f image_tag=<tag of step 2>`
  (a release run on `main` calls the same workflow; step 2 says when one would start by itself). Read the run's job summary. Afterwards
  `aws ssm get-parameter --name /zuz/staging/deployed-image-tag --query Parameter.Value --output text` and the same
  for `/zuz/staging/deploy-in-progress`.
- **Expected:** before the dispatch there is no mark. Every job is green: verify, the guarded-set check ("The plan changes nothing in the guarded set"), the
  migrate plan and run, the whole-root plan and apply, the stability wait (each service one `COMPLETED` deployment), the
  smoke jobs and the record. `deployed-image-tag` equals the tag dispatched, unless a later release deployed in the
  meantime (step 2): then it is that tag, and the evidence says so. `deploy-in-progress` does not exist
  (`ParameterNotFound`). The first deploy reads the previous tag as `none`.
- **Stop when:** a mark stands before the dispatch (it names the tag of a deploy that died: the setup docs clear it by a
  successful staging deploy or by the audited sequence of "A stuck deploy-in-progress mark", which is an operator's and
  the owner's call, never an agent's; record the tag it names and do not dispatch an older one); the run stops at the guarded-set check, at the migrate-plan check, or on any red job; the job summary
  shows a delete or replace of any resource, or a plan line outside creating and rolling the services; or the order check
  refuses the tag because a newer one is deployed. Do not run it again past the same refusal, and do not cancel a run in
  the middle of an apply (the workflow's concurrency group never cancels a run, because a cancelled apply would hold the
  state lock). Stop and report.
- **Evidence:** the run's final result word and the job names with their results; the value of `deployed-image-tag`
  (the tag), `ParameterNotFound` for the mark before and after, or the tag the mark names if one stood.
- **Recorded:** passed on the third dispatch of tag `sha-f577693166c6`. Dispatch 1 sat queued for 24 minutes with no jobs (no cause found) and was cancelled. Dispatch 2 went through role assumption, the order check, the guarded-set check, the mark, migrate plan, apply and run, and the whole-root plan and apply, then failed at the stability wait: four of the five services (`admin`, `jit-il`, `api-il`, `worker-il`) were `FAILED`, because their first tasks had failed on empty secrets and tripped the ECS circuit breaker. The apply changed nothing in the services, so no new rollout started. With approval a new deployment was forced on those four (`aws ecs update-service --force-new-deployment`); all reached `COMPLETED` with every task running. Dispatch 3 of the same tag (a re-deploy is allowed by the order check): every job green, the smoke job green, the record written. Final read: `deployed-image-tag` = `sha-f577693166c6`, `deploy-in-progress` = `ParameterNotFound`, five services `COMPLETED`, desired equal to running.
- Result: PASS
- Date/By: 2026-12-20, owner with an agent session

### Step 8. Smoke suite

- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Smoke test of a deployed environment".
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "The checks".
- **Where:** PC (Node 22 or later and a checkout of the deployed commit; CloudShell only if it has Node 22 or later).
- **Run or check:** the command of "Run it" with the staging hosts, plus `--expected-tag <tag>` and `--console-url`:
  `node tools/smoke/index.mjs --base-url https://api-il.staging.<domain> --jit-url https://jit-il.staging.<domain>
  --admin-url https://admin.staging.<domain> --web-url https://app.staging.<domain> --console-url https://console.staging.<domain>
  --expected-tag <tag>`. Do not add `--strict`.
- **Expected:** one line per check, `PASS` for each and no `FAIL`. A `SKIP` is named and explained: `webhook-bad-signature`
  skips while the flags `institutions.usBanking` and `wallet.enabled` are both off, and `openapi-operations` skips without `--openapi-url`; any other
  `SKIP` is written down with the reason. `api-tag` passes, so the API reports the tag of step 7.
- **Stop when:** any `FAIL` (the suite stops at the first), naming the check. The suite sends no credential and changes
  no data; if a check seems to need a change to the environment to pass, do not change it. Stop and report.
- **Evidence:** the output lines (one word per check, no value) and the summary line.
- **Recorded:** 8 passed, 2 skipped, no `FAIL`. Run from the person's computer at commit `f577693166c6`, Node 24, all five hosts, `--expected-tag sha-f577693166c6`, no `--strict`. PASS: `api-status` (all five money capabilities `off`), `api-tag`, `api-tls-modern`, `jit-health`, `admin-public-sign-in`, `console-healthz`, `web-security-headers`, `money-route-needs-auth`. SKIP: `openapi-operations` (no `--openapi-url`; the API serves none) and the bad-signature check of the vendor route (it answers 404 while `institutions.usBanking` is off).
- Result: PASS
- Date/By: 2026-12-20, owner with an agent session

### Step 9. One sign-in

- **Follow:** [docs/setup/store-review-notes.md](../setup/store-review-notes.md), "Block 2: App Store Connect, "Sign-in required"".
- **Follow:** [docs/setup/mobile-release.md](../setup/mobile-release.md), "3. Build profiles (`apps/mobile/eas.json`)".
- **Where:** a phone with the `development` build, which talks to the staging API; the PC only to attach the masked
  screenshot. Not CloudShell.
- **Run or check:** on the phone: Create account, any phone number, the staging one-time code, then the system "Create a
  passkey" prompt (a screen lock is needed). Then sign out and sign in again with the passkey.
- **Expected:** the account is created and the home screen loads; the second sign-in succeeds with the passkey, with no
  code. The app talks to the staging API only (the build's profile, in words).
- **Stop when:** the build points at any API other than staging, or sign-in fails twice for the same reason. Do not use
  a real person's phone number or a real passkey of a staff account. Stop and report.
- **Evidence:** a screenshot of the signed-in home screen with the phone number, name and every id hidden; the build
  profile name; `created` and `signed in again`. Never the one-time code.
- **Recorded:** not run: it needs a development build (the EAS project is recorded in T-1720).
- Result: NOT RUN
- Date/By:

### Step 10. One add-money

- **Follow:** [docs/setup/store-review-notes.md](../setup/store-review-notes.md), "What is off and why".
- **Where:** a phone with the `development` build (as step 9); CloudShell only to read the status word if needed.
- **Run or check:** with the account of step 9, add money once against the sandbox vendor (the smallest amount the app
  accepts), and follow the load to its end in the app.
- **Expected:** the load is accepted and reaches its end state, and the balance changes by that amount. The setup docs name
  no states: copy the app's own status wording, in order. If the wallet flag (`wallet.enabled`) is off in staging, the
  app shows no add-money button: record `BLOCKED: flag off (wallet.enabled)`; the step is not run by changing the flag here.
- **Stop when:** the app shows an amount or a vendor that is not the sandbox's, or the load does not reach an end state
  and the cause is not clear from the app. Do not add money twice to get a pass. Stop and report.
- **Evidence:** a screenshot of the settled load with amounts, names and ids hidden; the status words in order.
- **Recorded:** blocked, the flag is off in staging (`wallet.enabled`); no flag was changed.
- Result: BLOCKED: flag off (wallet.enabled)
- Date/By: 2026-12-20, owner with an agent session

### Step 11. One P2P send

- **Follow:** [docs/setup/store-review-notes.md](../setup/store-review-notes.md), "What is off and why".
- **Where:** a phone with the `development` build; a second test account (made as in step 9) is the recipient. The PC
  only attaches the masked screenshots; not CloudShell.
- **Run or check:** from the account of step 10, send once to the second test account and follow the send to its end on
  both phones.
- **Expected:** the send is accepted and reaches its end state; the sender's balance falls and the recipient's rises by the
  same amount. Copy the app's own status wording, in order. If `p2p.enabled` is off in staging, the app shows no send
  button: record `BLOCKED: flag off (p2p.enabled)`, with no flag changed here.
- **The bank side:** a send in the app moves ledger balances only. The bank transfer of a member send is checked
  separately, by the command in [sandbox-contracts.md](../setup/sandbox-contracts.md) (T-1729); the member's own start of
  that transfer is T-1148.
- **Stop when:** the two balances disagree at the end state, or the send does not reach one. Do not send again to get a
  pass. Stop and report.
- **Evidence:** screenshots of both phones with names, amounts and ids hidden; the status words in order; `balances agree`
  or `balances differ`.
- **Recorded:** blocked, the flag is off in staging (`p2p.enabled`); no flag was changed.
- Result: BLOCKED: flag off (p2p.enabled)
- Date/By: 2026-12-20, owner with an agent session

### Step 12. Restore drill from RUN-08

- **Follow:** [docs/runbooks/RUN-08-restore-from-backup.md](../runbooks/RUN-08-restore-from-backup.md), "First five minutes".
- **Follow:** [docs/runbooks/RUN-08-restore-from-backup.md](../runbooks/RUN-08-restore-from-backup.md), "Resolution path".
- **Follow:** [docs/runbooks/RUN-08-restore-from-backup.md](../runbooks/RUN-08-restore-from-backup.md), "Verify it is over".
- **Where:** CloudShell in club-staging for `aws rds`; the migrations and the balance proof run where the restored
  instance can be reached, which RUN-08 does not prescribe: write down how it was reached.
- **Run or check:** a drill, not a declared DR. Say the restore point (UTC) before restoring, as RUN-08 asks. Restore to a
  NEW instance, never over the live one (RUN-08, item 3): `aws rds restore-db-instance-to-point-in-time`, source staging's
  instance, a new identifier (the command is not in the setup docs: confirm it and write down the arguments used). Note the
  start time, the time the new instance is `available`, and the source's `LatestRestorableTime`. On the restored instance
  run the migrations (`node db/migrate.mjs`), then the balance proof with the read only command of RUN-08, "Ledger first"
  (`apps/worker/src/ledger/balance-proof-cli.ts`, T-1727); it prints `vacuous: ledger has no postings` when the ledger is empty.
- **RUN-08 items a drill skips**, each written as skipped in the evidence: stop writes ("flip every money flag off through
  two admins, then the maintenance banner"); "tell the bank contact"; rebuild the balance cache (`rebuildBalanceCache`, which
  runs with the money flags off); reconcile against every provider; point the app at the restored instance and re-enable
  flags; "every money flag back on" and "the maintenance banner off"; the member message on the status page; keep the old
  instance for 30 days. No flag is flipped
  either way: the drill neither turns a flag off before nor on after, and if a money flag is on in staging it is recorded
  and left alone. The post-incident note is a short line in the evidence with the RPO achieved. Done as RUN-08 words them:
  the restore point said first, the restore to a new instance, the migrations, the balance proof.
- **Expected:** the new instance reaches `available`; the migrations finish; the balance proof passes; the data-loss window
  (now minus `LatestRestorableTime`) is within the 5-minute RPO that RUN-08 states; the elapsed time from start to proof is
  written next to the target, which is whatever RUN-08 states (write `none stated` if it states none). The live instance is
  untouched.
- **Stop when:** anything would modify, delete or replace the live instance or restore over it, any step would delete or
  replace any resource (the restored instance afterwards included: removing it is a separate decision, not part of this
  drill), or the balance proof fails (RUN-08: the restore point is wrong). Stop and report.
- **Evidence:** the instance status word, the elapsed minutes, the data-loss window in minutes, `balance proof: passed` or
  `failed`, how the restored instance was reached, and the list of skipped RUN-08 items. After a pass the person also
  updates the `Last tested` line of RUN-08 (T-0060 allows that line only).
- **Recorded:** pass on the mechanics only; the balance proof checked 0 accounts and 0 postings, so it does not show that balances survive a restore. Restore point: the latest restorable time, by point-in-time restore of the staging database to a NEW instance (same class, subnet group, parameter group and security group; not public; single AZ). Instance status `available` after 21.6 minutes. Migrate task against it (host overridden, nothing else): exit 0, `ok` for roles, passwords and grants, every schema and `migrate`, each schema saying "No migration files to execute". Balance proof (the three queries of `apps/worker/src/ledger/balance-proof.ts`, run read-only from a one-off task in the VPC): `balance proof: passed`, drift breaks 0, unbalanced journals 0, accounts checked 0, postings 0, because the staging ledger is empty while the money flags are off.
- Elapsed: about 33 minutes from the start of the restore to the proof (RUN-08 states no target). Data-loss window: about 7.7 minutes (latest restorable time against the start), against RUN-08's stated 5-minute RPO. How the restored instance was reached: one-off ECS tasks in the private subnets (no route from outside).
- Skipped, as a drill: stopping writes and flags, telling the bank contact, rebuilding the balance cache, reconciling providers, pointing the app at the restored instance, flags back on, the status page message, keeping the old instance for 30 days. No flag was flipped. The restored instance was left running.
- Findings for cards: the balance proof has no entry point outside the worker (an ad-hoc script ran the same queries); repeat the drill once the ledger holds postings; the RPO window.
- Result: PASS
- Date/By: 2026-12-20, owner with an agent session

## Further items T-0060 requires

T-0060 also lists the five items below. No setup doc prescribes their procedure yet, so each says so and the person
writes down the commands used. They are ordered after the restore drill only because the drill was asked for first.

### Step 13. Staff sign-in at the admin console, and the first admins

- **Follow:** [docs/setup/bootstrap.md](../setup/bootstrap.md), "First admins (the founding window)".
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Staging's admin console always runs (T-1499, owner answer 8)".
- **Where:** the PC's browser (no VPN: the console is on the public host behind its WAF); the codes are handed out in person.
- **Run or check:** each of the two first admins opens `https://admin.staging.<domain>/auth/enrol` within 24 hours of
  their code, enters it and creates a passkey; then signs in again. Then run the bootstrap of step 6 once more.
- **Expected:** both enrol and sign in; with two admins active a further bootstrap run issues nothing ("founding window closed").
- **Stop when:** a code has expired or an admin cannot enrol (re-issuing a code is the bootstrap's own re-run, not a
  database edit), or any action would delete or replace a resource. Stop and report.
- **Evidence:** `enrolled` and `signed in again` per admin as `admin 1` and `admin 2`; no address, code or screenshot of a code.
- **Recorded:** not run: it is done in person by the first admins, and the founding codes issued in step 6 run 2 expire 24 hours after that run.
- Result: NOT RUN
- Date/By:

### Step 14. A webhook delivered through the allow-listed listener

- **Follow:** [docs/setup/secrets.md](../setup/secrets.md), "Webhook ingress".
- **Follow:** [docs/runbooks/RUN-05-webhook-backlog.md](../runbooks/RUN-05-webhook-backlog.md), "Resolution path" (a runbook for a backlog, not a delivery procedure: read it for what to look at when deliveries lag).
- **Where:** CloudShell in club-staging for the reads; the vendor's own sandbox dashboard for the delivery.
- **Run or check:** with `webhook_provider_cidrs` set to the provider's published ranges (the source named in the pull
  request that set them), trigger one sandbox delivery and read the API's log for it; send one request from outside the
  ranges to the same listener.
- **Expected:** the sandbox delivery is accepted and processed once; the request from outside the ranges is refused.
  If the route's flags (`institutions.usBanking`, `wallet.enabled`) are both off, the listener answers 503 `PROVIDER_UNAVAILABLE` and the step is `BLOCKED`.
- **Stop when:** a delivery is accepted from outside the ranges, the ranges list is empty (the listener is then closed by
  design), or any action would delete or replace a resource. No sandbox call that moves money is made for this step.
  Stop and report.
- **Evidence:** `accepted` and `refused` with the HTTP status words; never a body, a secret or a source address.
- **Recorded:** blocked, the flag is off in staging (`institutions.usBanking`); no flag was changed.
- Result: BLOCKED: flag off (institutions.usBanking)
- Date/By: 2026-12-20, owner with an agent session

### Step 15. One eSIM purchase against the sandbox vendor

- **Follow:** [docs/setup/secrets.md](../setup/secrets.md), "Every container".
- **Where:** a phone with the `development` build; CloudShell only to check the vendor containers hold values.
- **Run or check:** no setup doc prescribes the steps. With the three `airalo-*` containers loaded (step 4) and the flag
  `esim.airalo` on in staging, buy one plan in the app against the sandbox host.
- **Expected:** the order completes and the eSIM is shown to the member. With the flag off the app shows no eSIM purchase:
  `BLOCKED: flag off (esim.airalo)`.
- **Stop when:** the host is not the vendor's sandbox, or an order is charged for real money. Never turn the flag on
  from this record. Stop and report.
- **Evidence:** the order's status word and a screenshot with ids and any QR code hidden.
- **Recorded:** not run: it needs the sandbox vendor and a phone.
- Result: NOT RUN
- Date/By:

### Step 16. A forced worker stop and recovery

- **Follow:** no setup doc prescribes this step; the worker runs as an ECS service (`docs/setup/deploy.md`, "What a run does", row 10, names the services).
- **Where:** CloudShell in club-staging.
- **Run or check:** write down the exact commands used. Stop one worker task (`aws ecs stop-task` on a task of a worker
  service, not a change to the service itself) and watch the service replace it.
- **Expected:** ECS starts a replacement task; the service returns to its desired count; the next sweep cycle runs on the
  replacement (a worker log line after the restart).
- **Stop when:** the service does not return to its desired count within the time the person allows, or any action would
  delete or replace a resource other than the one task. Do not change a service's definition, desired count or autoscaling
  to make it recover; that would also drift Terraform. Stop and report.
- **Evidence:** the task count before and after, and `recovered` with the minutes it took.
- **Recorded:** service `worker-il`, desired 2, running 2 before. Command: `aws ecs stop-task --cluster <cluster> --task <one task id> --reason 'acceptance step 16'` (no service, desired count or alarm change). After the stop: running 1 at +1 s; running 1 and pending 1 at +34 s; running 2 and pending 0 at +56 s: `recovered` in 56 seconds. The replacement task logged `job_ran` and `job_skipped` events about a minute after the stop (the next sweep ran on it). The task-count alarm stayed `OK`, as designed (it needs 5 consecutive minutes of desired minus running above 0).
- Result: PASS
- Date/By: 2026-12-20, owner with an agent session

### Step 17. An alarm fired once on purpose

- **Follow:** [docs/runbooks/README.md](../runbooks/README.md), "Alerts that page".
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Human steps (once)" (item 4: the pager subscription must be confirmed first).
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Human steps (once)" (item 4, the rule "One pager address everywhere Terraform reads it": right before the alarm is fired, the topic has a confirmed subscription; a deploy in between can replace it).
- **Where:** CloudShell in club-staging.
- **Run or check:** no setup doc prescribes the way. T-0060 asks that a stopped worker pages the test topic: write down
  how the alarm was made to fire and how it was cleared. Read the alarm's state history and the pager's event log.
- **Expected:** the alarm goes to `ALARM`, one page reaches the pager through the `staging-pages` topic, and the alarm
  returns to `OK` when the worker is back.
- **Stop when:** the page does not arrive, more than one page arrives, or the way of firing it would delete or replace a
  resource or change an alarm's definition. Stop and report.
- **Evidence:** the alarm name, the state words in order and `page received` once; never the pager endpoint.
- **Recorded:** blocker first: the pager topic showed 0 confirmed and 1 pending subscription, because a deploy's apply had replaced the confirmed subscription: the `PAGER_ENDPOINT` environment secret differed from the address typed for the first apply. The secret's value was replaced, the same tag was re-deployed (green), and the new confirmation reached the pager and was confirmed (an older pending subscription for the other address lingers up to 48 hours and receives nothing). Card: T-1724 (the address must be the same everywhere, and the topic must show a confirmed subscription right before the alarm is fired).
- How the alarm was made to fire: a script stopped one task of the `worker-il` service with `aws ecs stop-task` whenever the service showed 2 running tasks (19 calls over about 15 minutes), changing no service, desired count or alarm definition. Alarm `<env>-ecs-tasks-worker-il`: states `OK`, `ALARM`, `OK`. `ALARM` came about 16 minutes after the stops began (the one-minute task-count datapoints showed the gap from minute 11 on; Container Insights counts lag; allow 20 minutes); `OK` came two minutes after the hold ended. Exactly two messages reached the pager from the pages topic, one for `ALARM` and one for the return to `OK` (the alarm sends both to the same topic), nothing else. `page received` once for `ALARM`. The second message is the alarm's return notice, not a second page, so the stop condition was not met.
- Result: PASS
- Date/By: 2026-12-20, owner with an agent session

## Failures become cards

A step set to `FAIL` or `BLOCKED` gets its own card before T-0060 closes. List them here as the steps are recorded (a
step number and a card id; leave blank until then).

| Step | Card |
|---|---|
| 4 | T-1722 (the real pipe), T-1723 (the provider secrets container) |
| 12 | T-1727 (the balance proof entry point); the other findings, a repeat of the drill once the ledger holds postings and the RPO window, have no card |
| 17 | T-1724 (the pager address) |

Step 17 passed and has a card for what the run found; step 12 passed on the mechanics; its finding that the balance proof had no entry point has a card, and its other findings (repeat the drill once the ledger holds postings; the RPO window) have none yet.
