# Staging acceptance record (T-0060)

## What this is

The record that T-0060 asks for: one ordered list of the steps that bring `club-staging` up from nothing and show it
works, to be filled in by a person as each step is run. It is the empty form only. Each step says which section of the
setup docs to follow, the command or check that proves it, what a good result looks like in words, a `Result:` line, a
`Date/By:` line and when to stop. T-1687 created this file so that the run on AWS is a fill-in and nothing more; T-0060
stays open until the lines below are filled in and every failed step has its own card.

The steps follow the setup docs in the order they prescribe: release, the first apply of staging, secrets, database,
bootstrap, deploy, the smoke suite, then one sign-in, one add-money, one P2P send and the restore drill of RUN-08. The
five items after them are the rest of what T-0060 lists; no setup doc prescribes their procedure yet.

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
scope too: this record never turns a flag on, and a step whose flag is off is recorded `BLOCKED` with the flag's name.

## Nothing is recorded yet

No result, date or pass is filled in anywhere below. Every `Result:` line reads `NOT RUN` and every `Date/By:` line is
empty. Nothing in this file shows that a step has been run, that staging works, or that it does not.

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
  stays `NOT RUN` with the reason, or the run is recorded as not from nothing.

## How to record a step

- Set `Result:` to `PASS`, `FAIL` or `BLOCKED` followed by a reason in words. Leave it `NOT RUN` until the step is run.
- Set `Date/By:` to the UTC date and the initials or role of the person, never a full name or an e-mail address.
- Attach only the masked lines the step's `Evidence:` names. Replace every account id with `<staging id>` or
  `<shared id>`, every ARN, role, key and resource id with `<id>`, every address, phone number and one-time code with
  `<value>`. Full output stays in the person's terminal and is not committed. If a line holds anything you are unsure
  about, mask it.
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
- **Run or check:** in the staging region, list what ZuZ would own and read each list:
  - `aws ecs list-clusters`, `aws rds describe-db-instances --query 'DBInstances[].DBInstanceIdentifier'`,
    `aws ec2 describe-vpcs --query 'Vpcs[?!IsDefault].VpcId'`
  - `aws secretsmanager list-secrets --filters Key=name,Values=zuz/staging/ --query 'SecretList[].Name'`
  - `aws ssm get-parameters-by-path --path /zuz/staging/ --recursive --query 'Parameters[].Name'`
  - on the PC, only the names of what GitHub holds: `gh variable list --repo bitach-igp/zuzime --json name --jq '.[].name'`
    and the same with `--env staging`; secrets by name only (`gh secret list --env staging`). Never print a value.
- **Expected:** every AWS list is empty. The repository variable names of "4. Set the repository variables" are present,
  `AWS_WORKLOAD_REGION` among them, and the environment `staging` holds `TERRAFORM_VARS` and `PAGER_ENDPOINT`.
- **Stop when:** a list is not empty, or a name is missing: stop and report. Do not delete anything to make a list
  empty, and do not create the missing variable from this record; whether to take staging down is the owner's decision
  ("What from nothing requires").
- **Evidence:** the five lists as `empty` or the count of entries; the variable and secret names present, as a list of
  names.
- Result: NOT RUN
- Date/By:

### Step 2. Release one commit and read its record

- **Follow:** [docs/setup/release.md](../setup/release.md), "Release a commit" and "The release record (T-0087)".
- **Follow:** [docs/setup/release.md](../setup/release.md), "Check it worked".
- **Where:** PC for `gh`; CloudShell (club-shared session) for the AWS reads.
- **Run or check:** use the tag of the newest green release on `main`, or start one for a commit already on `main`:
  `gh workflow run release.yml --repo bitach-igp/zuzime --ref main -f ref=<commit>`. Then read the record
  (`aws ssm get-parameter --name /zuz/release/images/<tag> --query Parameter.Value --output text | jq .`) and the push time of each of
  the five images (the loop of "Check it worked"). Staging runs from the eu-west-1 replica: check each digest of the
  record exists there (the paragraph 'Before the first eu-west-1 deploy' near the top of `release.md` names the check).
- **Expected:** the release run is green; the record names exactly `admin`, `api`, `console`, `migrate` and `worker`, each
  with a digest; each image prints a push time; each digest is found in the replica region. No image failed the scan gate.
- **Stop when:** the run is red, a digest is missing in the replica, or the scan gate failed: stop and report. Do not
  deploy that tag, and do not copy or re-push an image to make it appear.
- **Evidence:** the tag (`sha-` and 12 characters is not secret), the five repository names with `present`, the run's
  result word. Not the digests, not the registry host.
- Result: NOT RUN
- Date/By:

### Step 3. First apply of `envs/staging`

- **Follow:** [infra/terraform/README.md](../../infra/terraform/README.md), "Bootstrap order" (item 4).
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Why migrate first, and how the order is enforced".
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Human steps (once)" (item 4: confirm the pager subscription).
- **Where:** PC (Terraform 1.9.8, a checkout of the commit of step 2, the staging operator session that assumes
  `OrganizationAccountAccessRole`).
- **Run or check:** `terraform init -backend-config=backend.hcl`, then `terraform plan -out staging.tfplan` with the
  README's variables plus the tag of step 2 and its record digests (`image_tag`, `image_digests`); read the plan; only
  then `terraform apply staging.tfplan`. Afterwards `terraform output -json | jq 'keys'` and the pager check
  (`aws sns list-subscriptions-by-topic` on the `staging-pages` topic).
- **Expected:** the plan has creates and reads only: "Plan: N to add, 0 to change, 0 to destroy". The apply ends without
  error; the output keys include `migrate_task` and `ecs_service_names`; the pager subscription is confirmed (not
  `PendingConfirmation`) after the person opens the confirmation request. The services may not be stable yet (secrets and
  the database come next); record what is seen, stability is proved in step 7.
- **Stop when:** the plan shows any change or destroy, or a replace (`-/+`): stop and report, and do not apply. Any
  action that would delete or replace a resource, or any plan line outside the creates above, is the same: stop and
  report. A plan that names an account other than club-staging stops the run.
- **Evidence:** the plan's summary line, the apply's last line, the output key names, `confirmed` or `pending`.
  Never an output value, a plan body or an id.
- Result: NOT RUN
- Date/By:

### Step 4. Secrets

- **Follow:** [docs/setup/secrets.md](../setup/secrets.md), "Generate and load".
- **Follow:** [docs/setup/secrets.md](../setup/secrets.md), "Every container".
- **Where:** PC (the tool is `node tools/secrets/index.mjs` from the checkout, Node 22); the vendor values are typed or
  piped by the person into `aws secretsmanager put-secret-value` from CloudShell or the PC.
- **Run or check:** `node tools/secrets/index.mjs --env staging --region <staging region> --dry-run`, read it, then the
  same without `--dry-run`. Load, by hand and by name, every vendor container that the providers selected in staging's
  variables need, from "Every container". Run the dry run once more.
- **Expected:** the first dry run prints `would-load` for each generated secret and nothing else; the real run prints
  `loaded` for each; the last dry run prints `kept` for each generated secret and no `would-load`. No line says
  `invalid`, `no-container`, `pair-mismatch`, `pair-incomplete` or `failed`. The vendor containers the selected providers
  need each hold a value (checked by name with `aws secretsmanager describe-secret`, never by reading the value).
- **Stop when:** any `invalid`, `no-container`, `pair-mismatch`, `pair-incomplete`, `failed` or `rotated` line, or a
  `kept` on a first run: stop and report. Never use `--rotate`, never name `pii-data-key` or `pii-index-key`, and do not
  delete or replace a secret to clear a line.
- **Evidence:** the tool's output lines (they hold names and one word each, no value), and the list of vendor container
  names that now hold a value.
- Result: NOT RUN
- Date/By:

### Step 5. Database

- **Follow:** [docs/setup/database.md](../setup/database.md), "Secrets".
- **Follow:** [docs/setup/database.md](../setup/database.md), "Run it".
- **Where:** CloudShell in club-staging (the task is started through the ECS API; no route into the VPC is needed).
- **Run or check:** the four `db-*` secrets hold values (step 4). Take the cluster, task definition, subnets and
  security groups from `terraform output migrate_task` (PC) and start the one-off task with `aws ecs run-task` as in "Run it".
  Read `aws ecs describe-tasks` (stop code and container exit code) and the task's log group `/zuz/zuz-staging-migrate`.
- **Expected:** the log prints `ok   roles`, `ok   passwords and grants` and `ok   migrate` in that order; the container exits
  0 and the stop code is `EssentialContainerExited`. No password appears.
- **Stop when:** a `FAIL <step>` line or a non-zero exit: stop and report; the task is safe to start again once the cause
  is known, but do not edit a role or a grant by hand. Any action that would delete or replace a resource, or a task
  definition other than the one `migrate_task` names: stop and report.
- **Evidence:** the three `ok` lines, the stop code and the exit code. Not the network configuration.
- Result: NOT RUN
- Date/By:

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
- **Stop when:** a `failed` line, exit 1, or a count other than ten on a first run: stop and report. The founding codes are
  secret: do not paste a `founding_invite` line or any code. Any action that would delete or replace a resource: stop
  and report. A query that cannot run for lack of a route is `BLOCKED` for that query, not a pass.
- **Evidence:** the two `done` lines and each stop code; the legal line; the query results if run. Not the invite lines,
  not the addresses.
- Result: NOT RUN
- Date/By:

### Step 7. Deploy

- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "What a run does".
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "A stuck deploy-in-progress mark".
- **Where:** PC for the dispatch (`gh`, or Actions, "Run workflow", from `main`); CloudShell in club-staging for the reads
  afterwards.
- **Run or check:** `gh workflow run deploy.yml --repo bitach-igp/zuzime --ref main -f environment=staging -f image_tag=<tag of step 2>`
  (a release run on `main` calls the same workflow). Read the run's job summary. Afterwards
  `aws ssm get-parameter --name /zuz/staging/deployed-image-tag --query Parameter.Value --output text` and the same
  for `/zuz/staging/deploy-in-progress`.
- **Expected:** every job is green: verify, the guarded-set check ("The plan changes nothing in the guarded set"), the
  migrate plan and run, the whole-root plan and apply, the stability wait (each service one `COMPLETED` deployment), the
  smoke jobs and the record. `deployed-image-tag` equals the tag; `deploy-in-progress` does not exist
  (`ParameterNotFound`). The first deploy reads the previous tag as `none`.
- **Stop when:** the run stops at the guarded-set check, at the migrate-plan check, or on any red job: stop and report,
  and do not run it again past the same refusal. The job summary shows a delete or replace of any resource, or a plan
  line outside creating and rolling the services: stop and report. Do not cancel a run in the middle of an apply: the
  workflow's concurrency group never cancels a run, because a cancelled apply would hold the state lock.
- **Evidence:** the run's final result word and the job names with their results; the value of `deployed-image-tag`
  (the tag), `ParameterNotFound` for the mark.
- Result: NOT RUN
- Date/By:

### Step 8. Smoke suite

- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Smoke test of a deployed environment".
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "The checks".
- **Where:** PC (Node 22 or later and a checkout of the deployed commit; CloudShell only if it has Node 22 or later).
- **Run or check:** the command of "Run it" with the staging hosts, plus `--expected-tag <tag>` and `--console-url`:
  `node tools/smoke/index.mjs --base-url https://api-il.staging.<domain> --jit-url https://jit-il.staging.<domain>
  --admin-url https://admin.staging.<domain> --web-url https://app.staging.<domain> --console-url https://console.staging.<domain>
  --expected-tag <tag>`. Do not add `--strict`.
- **Expected:** one line per check, `PASS` for each and no `FAIL`. A `SKIP` is named and explained: `webhook-bad-signature`
  skips while the flag `institutions.usBanking` is off, and `openapi-operations` skips without `--openapi-url`; any other
  `SKIP` is written down with the reason. `api-tag` passes, so the API reports the tag of step 7.
- **Stop when:** any `FAIL` (the suite stops at the first): stop and report, naming the check. The suite sends no
  credential and changes no data; if a check seems to need a change to the environment to pass, stop and report, do not change it.
- **Evidence:** the output lines (one word per check, no value) and the summary line.
- Result: NOT RUN
- Date/By:

### Step 9. One sign-in

- **Follow:** [docs/setup/store-review-notes.md](../setup/store-review-notes.md), "Block 2: App Store Connect".
- **Follow:** [docs/setup/mobile-release.md](../setup/mobile-release.md), "3. Build profiles".
- **Where:** a phone with the `development` build, which talks to the staging API; the PC only to attach the masked
  screenshot. Not CloudShell.
- **Run or check:** on the phone: Create account, any phone number, the staging one-time code, then the system "Create a
  passkey" prompt (a screen lock is needed). Then sign out and sign in again with the passkey.
- **Expected:** the account is created and the home screen loads; the second sign-in succeeds with the passkey, with no
  code. The app talks to the staging API only (the build's profile, in words).
- **Stop when:** the build points at any API other than staging, or sign-in fails twice for the same reason: stop and
  report. Do not use a real person's phone number or a real passkey of a staff account.
- **Evidence:** a screenshot of the signed-in home screen with the phone number, name and every id hidden; the build
  profile name; `created` and `signed in again`. Never the one-time code.
- Result: NOT RUN
- Date/By:

### Step 10. One add-money

- **Follow:** [docs/setup/store-review-notes.md](../setup/store-review-notes.md), "What is off and why".
- **Where:** a phone with the `development` build (as step 9); CloudShell only to read the status word if needed.
- **Run or check:** with the account of step 9, add money once against the sandbox vendor (the smallest amount the app
  accepts), and follow the load to its end in the app.
- **Expected:** the load is accepted, shows a pending state, then settled; the balance changes by that amount. If the
  wallet flag (`wallet.enabled`) is off in staging, the app shows no add-money button: that is `BLOCKED: flag off` and the
  step is not run by changing the flag here.
- **Stop when:** the app shows an amount or a vendor that is not the sandbox's, or the load ends in any state other than
  settled and the cause is not clear from the app: stop and report. Do not add money twice to get a pass.
- **Evidence:** a screenshot of the settled load with amounts, names and ids hidden; the status words in order.
- Result: NOT RUN
- Date/By:

### Step 11. One P2P send

- **Follow:** [docs/setup/store-review-notes.md](../setup/store-review-notes.md), "What is off and why".
- **Where:** a phone with the `development` build; a second test account (made as in step 9) is the recipient. The PC
  only attaches the masked screenshots; not CloudShell.
- **Run or check:** from the account of step 10, send once to the second test account and follow the send to its end on
  both phones.
- **Expected:** the send is accepted and settles; the sender's balance falls and the recipient's rises by the same amount.
  If `p2p.enabled` is off in staging, the app shows no send button: `BLOCKED: flag off`, with no flag changed here.
- **Stop when:** the two balances disagree after settlement, or the send ends in any other state: stop and report. Do not
  send again to get a pass.
- **Evidence:** screenshots of both phones with names, amounts and ids hidden; the status words in order; `balances agree`
  or `balances differ`.
- Result: NOT RUN
- Date/By:

### Step 12. Restore drill from RUN-08

- **Follow:** [docs/runbooks/RUN-08-restore-from-backup.md](../runbooks/RUN-08-restore-from-backup.md), "First five minutes".
- **Follow:** [docs/runbooks/RUN-08-restore-from-backup.md](../runbooks/RUN-08-restore-from-backup.md), "Resolution path".
- **Follow:** [docs/runbooks/RUN-08-restore-from-backup.md](../runbooks/RUN-08-restore-from-backup.md), "Verify it is over".
- **Where:** CloudShell in club-staging for `aws rds`; the migrations and the balance proof run where the restored
  instance can be reached, which RUN-08 does not prescribe: write down how it was reached.
- **Run or check:** a drill, not a declared DR. Say the restore point (UTC) before restoring. Restore to a NEW instance
  (`aws rds restore-db-instance-to-point-in-time`, source: staging's instance, a new identifier). Note the start time, the
  time the new instance is `available`, and the source's `LatestRestorableTime`. On the restored instance run the
  migrations (`node db/migrate.mjs`), then the balance proof (`BalanceProof`).
- **Expected:** the new instance reaches `available`; the migrations finish; the balance proof passes; the data-loss window
  (now minus `LatestRestorableTime`) is within the 5-minute RPO that RUN-08 states; the elapsed time from start to proof is
  written next to the target, which is whatever RUN-08 states (write `none stated` if it states none). The live instance is
  untouched.
- **Stop when:** anything would modify, delete or replace the live instance, or restore over it: stop and report. A
  step that would delete or replace any resource, including the restored instance afterwards: stop and report; removing
  the restored instance is a separate decision, not part of this drill. A failed balance proof means the restore point is
  wrong (RUN-08): stop and report.
- **Evidence:** the instance status word, the elapsed minutes, the data-loss window in minutes, `balance proof: passed` or
  `failed`, and how the restored instance was reached. After a pass the person also updates the `Last tested` line of
  RUN-08 (T-0060 allows that line only).
- Result: NOT RUN
- Date/By:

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
- **Stop when:** a code has expired or an admin cannot enrol: stop and report; re-issuing a code is the bootstrap's
  own re-run, not a database edit. Any action that would delete or replace a resource: stop and report.
- **Evidence:** `enrolled` and `signed in again` per admin as `admin 1` and `admin 2`; no address, code or screenshot of a code.
- Result: NOT RUN
- Date/By:

### Step 14. A webhook delivered through the allow-listed listener

- **Follow:** [docs/setup/secrets.md](../setup/secrets.md), "Webhook ingress".
- **Follow:** [docs/runbooks/RUN-05-webhook-backlog.md](../runbooks/RUN-05-webhook-backlog.md), "Resolution path".
- **Where:** CloudShell in club-staging for the reads; the vendor's own sandbox dashboard for the delivery.
- **Run or check:** with `webhook_provider_cidrs` set to the provider's published ranges (the source named in the pull
  request that set them), trigger one sandbox delivery and read the API's log for it; send one request from outside the
  ranges to the same listener.
- **Expected:** the sandbox delivery is accepted and processed once; the request from outside the ranges is refused.
  If the route's flag (`institutions.usBanking`) is off, the listener answers `FEATURE_OFF` and the step is `BLOCKED`.
- **Stop when:** a delivery is accepted from outside the ranges, or the ranges list is empty (the listener is then closed by
  design): stop and report. No sandbox call that moves money is made for this step. Any action that would delete or replace a resource: stop and report.
- **Evidence:** `accepted` and `refused` with the HTTP status words; never a body, a secret or a source address.
- Result: NOT RUN
- Date/By:

### Step 15. One eSIM purchase against the sandbox vendor

- **Follow:** [docs/setup/secrets.md](../setup/secrets.md), "Every container".
- **Where:** a phone with the `development` build; CloudShell only to check the vendor containers hold values.
- **Run or check:** no setup doc prescribes the steps. With the three `airalo-*` containers loaded (step 4) and the flag
  `esim.airalo` on in staging, buy one plan in the app against the sandbox host.
- **Expected:** the order completes and the eSIM is shown to the member. With the flag off the app shows no eSIM purchase:
  `BLOCKED: flag off`.
- **Stop when:** the host is not the vendor's sandbox, or an order is charged for real money: stop and report. Never turn
  the flag on from this record.
- **Evidence:** the order's status word and a screenshot with ids and any QR code hidden.
- Result: NOT RUN
- Date/By:

### Step 16. A forced worker stop and recovery

- **Follow:** no setup doc prescribes this step; the worker runs as an ECS service (`docs/setup/deploy.md`, "What a run does", row 10, names the services).
- **Where:** CloudShell in club-staging.
- **Run or check:** write down the exact commands used. Stop one worker task (`aws ecs stop-task` on a task of a worker
  service, not a change to the service itself) and watch the service replace it.
- **Expected:** ECS starts a replacement task; the service returns to its desired count; the next sweep cycle runs on the
  replacement (a worker log line after the restart).
- **Stop when:** the service does not return to its desired count within the time the person allows: stop and report.
  Do not change a service's definition, desired count or autoscaling to make it recover; that would also drift Terraform.
  Any action that would delete or replace a resource other than the one task: stop and report.
- **Evidence:** the task count before and after, and `recovered` with the minutes it took.
- Result: NOT RUN
- Date/By:

### Step 17. An alarm fired once on purpose

- **Follow:** [docs/runbooks/README.md](../runbooks/README.md), "Alerts that page".
- **Follow:** [docs/setup/deploy.md](../setup/deploy.md), "Human steps (once)" (item 4: the pager subscription must be confirmed first).
- **Where:** CloudShell in club-staging.
- **Run or check:** no setup doc prescribes the way. T-0060 asks that a stopped worker pages the test topic: write down
  how the alarm was made to fire and how it was cleared. Read the alarm's state history and the pager's event log.
- **Expected:** the alarm goes to `ALARM`, one page reaches the pager through the `staging-pages` topic, and the alarm
  returns to `OK` when the worker is back.
- **Stop when:** the page does not arrive, or more than one page arrives: stop and report. Any way of firing it that
  would delete or replace a resource, or change an alarm's definition: stop and report.
- **Evidence:** the alarm name, the state words in order and `page received` once; never the pager endpoint.
- Result: NOT RUN
- Date/By:

## Failures become cards

A step set to `FAIL` or `BLOCKED` gets its own card before T-0060 closes. List them here as the steps are recorded (a
step number and a card id; leave blank until then).

| Step | Card |
|---|---|
| | |
