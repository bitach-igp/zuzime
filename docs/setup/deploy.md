# Deploying an environment (T-0050)

`.github/workflows/deploy.yml` rolls one release tag onto **staging**. `release.yml` calls it after every release (T-0079, "The release chain" below); by hand, run it from `main` (Actions tab, deploy, Run workflow, "Use workflow from: main") to roll staging back:

```sh
gh workflow run deploy.yml --repo bitach-igp/zuzime --ref main -f environment=staging -f image_tag=sha-0123456789ab
```

Prod is not deployed from GitHub: no workflow holds a prod credential, declares a prod environment or runs a prod path. The AWS prod pipeline
(`docs/setup/prod-pipeline.md`) verifies, waits for its approver and deploys prod with the same script this job runs, `tools/release/deploy/deploy.sh`.

`image_tag` is the tag `release.yml` printed (`sha-` and 12 lowercase hex characters); anything else is refused before AWS is touched. The infrastructure code
that is applied is `main`'s, the images are the tag's: deploying an older tag runs old images on today's Terraform, which is what a rollback is.

**A deploy and a rollback take a tag; the images come from that tag's release record (T-0088).** The tag names the release, never the
image: `verify` reads `/zuz/release/images/<tag>` (club-shared, written once by `release.yml`'s record job as the release role, never
overwritten, T-0087, `docs/setup/release.md`, "The release record") and every image runs as `<ecr_registry>/zuz/<repo>@<digest>` from it:
Terraform's `image_digests` (keyed by repository: `api`, `worker`, `admin`, `console`, `migrate`; the jit service runs `zuz/api` by the
`api` digest), the migrate check and the service check. The tag still goes to Terraform as `image_tag` for `IMAGE_TAG` (the API reports
it, T-0095), the smoke's `--expected-tag` and the `/zuz/<env>/deployed-image-tag` records, which therefore stay tag-based: a tag resolves to
digests only through its record, so "staging ran this tag" means "staging ran these digests".

## The release chain (T-0079)

Every push to `main` that changes more than docs runs `release.yml`: it builds and scans the five images, writes the release record, then

1. `deploy-staging` calls `deploy.yml` with the release tag (below: deploy, migrate, smoke, record on staging) and passes the one secret that file reads, `PAGER_ENDPOINT`, by name (T-1559: `secrets: PAGER_ENDPOINT: ${{ secrets.PAGER_ENDPOINT }}`; the called file declares it under `workflow_call.secrets` with `required: true`). This is the best reading of the documentation, not an established fact until a release run shows it. GitHub Docs, "Reuse workflows" (https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows, read 2026-12-15), section "Using inputs and secrets in a reusable workflow": "The caller workflow must still pass the secret. Use `secrets: inherit` or pass the secret by name ... You can pass a secret by name even if it only exists in the environment." and "If the caller workflow doesn't pass an environment secret, the secret resolves to an empty string in the reusable workflow. The workflow run doesn't show an error." That fits release run 49410305815 (the pager check saw `PAGER` empty), so a bare `uses:` was not enough even though the called job runs on `environment: staging`. `required: true` only checks that the caller passes the name, not that the value is non-empty; the existing `https://` check in the called job still catches an empty value. The real proof is the next release run's step "Check the inputs, the variables and the secrets" in the `deploy` job. It is not `secrets: inherit`, which would hand `deploy.yml` every repository and organization secret. Concurrency group `deploy-staging`, never cancelled: a second release queues behind the first, and a cancelled apply would hold the state lock.
2. `handoff` (only if staging is green) proposes the commit to the prod pipeline. It declares no environment and holds exactly `contents: read` and `id-token: write`. It assumes `AWS_PROD_HANDOFF_ROLE_ARN` (T-0078), chains to `AWS_PROD_PIPELINE_STARTER_ROLE_ARN` (T-0084) and makes two calls: `aws codepipeline start-pipeline-execution` on `PROD_PIPELINE_NAME` (the source revision `COMMIT_ID` is the release commit; the variables `IMAGE_TAG` and `STAGING_RUN_URL` only label the execution) and `aws codepipeline get-pipeline-execution`. No Terraform, no `aws ecs`, no `ssm put-parameter`. With any of the three variables (or `AWS_REGION`) unset it ends green with a `::warning::`, and its summary says no prod release was proposed.
3. `remigrate-preview` (T-1583; `needs: [resolve, deploy-staging]`, so only if staging is green, in parallel with `handoff`, on `main` only and never in a fork) re-runs the standing preview's database migration when the release changed what the migrate image ships. `deploy.yml` hands out the tag staging ran before this deploy as its `workflow_call` output `previous_tag` (the value the `previous` step read from the deploy record before anything changed), so this job needs no AWS credential: it checks out the released commit with full history, resolves that tag to its one commit, runs `git diff --name-only <previous> <released> -- ':(top)db' ':(top)tools/migrate/Dockerfile'` (both commits validated as 40 lowercase hex first, the pathspecs after `--`) and, when anything differs, runs `gh workflow run preview-app.yml --ref main -f remigrate=true` (the by-hand run of T-1566, started for you) and then follows the run it started: `gh run list --workflow preview-app.yml --event workflow_dispatch --branch main` for the newest run created at or after the dispatch, then `gh run view` on its id (digits only), up to 20 polls of 30 s (ten minutes, inside the job's 15-minute timeout; both reads are covered by the same `actions: write`). **Dispatched is not migrated:** `preview-app` keeps one running and one pending run per concurrency group and every push to `main` starts one, so a dispatch that arrives while another run is in progress waits as the pending run, and the next push cancels it for a run that does not remigrate. The automatic run can therefore be superseded by a later push; the job warns when its run ends `cancelled`, `failure`, `timed_out` or `skipped`, or has not finished (or was not found) after the polls, and only a run that completed with `success` is reported as done. Its token is job-level and explicit: exactly `actions: write` and `contents: read` (the workflow's default stays `contents: read` and `id-token: write`; no other job holds `actions: write`), with no `id-token`, no environment and no secret: it holds no AWS credential and never touches AWS. It **fails open**: a previous tag that is `none`, `unknown` or unresolvable, a failed diff, a refused dispatch or a run that was superseded, failed or whose outcome is unknown each end the job green with a `::warning::` and a job-summary line naming the by-hand run, and the job has `continue-on-error: true`, so a release is never red because of it. The by-hand `preview-app` run with `remigrate` ticked is only needed if the automatic run did not happen, was superseded or failed (the warning says so). Re-running only the `remigrate-preview` job (Re-run job on the release run) reuses the original `previous_tag` and also works; re-running the whole release for a commit staging already runs compares the commit with itself and dispatches nothing.

Nothing in GitHub waits for the soak or for an approval: the pipeline's deploy build waits for the soak, and its approver approves in AWS. The variables are in `docs/setup/prod-pipeline.md`.

**`deploy.sh`.** The deploy job's steps from "read the previous tag" to "record the deployed tag", and the two failure summaries, are the phases of `tools/release/deploy/deploy.sh <phase>`: `previous`, `mark`, `init`, `migrate-plan`, `migrate-apply`, `migrate-run`, `plan`, `apply`, `services`, `smoke`, `record`, `on-failure`. `deploy.yml` runs them as steps because it re-assumes its OIDC role between them with an action a script cannot call; the pipeline's deploy build (T-1302) calls the same script with `ENVIRONMENT=prod` and `tools/release/deploy/configure-profiles.sh --codebuild`, which writes the `ci` profile (`credential_source = EcsContainer`, `role_arn = $PROD_CI_ROLE_ARN`) and chains `deploy` and `staging` from it. The build passes two regions (T-1309, T-1310), both required, with no fallback to `AWS_REGION`: `AWS_SHARED_REGION` (club-shared's region: the `ci` profile, the state backend, the release record) and `AWS_WORKLOAD_REGION` (prod's region, for the `deploy` and `staging` profiles). The script comes from the release revision, which is safe because it runs only after the approver reviewed the diff that contains it (Verify flags a diff that touches `tools/release/`); the pipeline's buildspecs and gate do not come from it.

**Prod site.** `deploy-web.yml` publishes staging only. Publishing the prod site is paused until it moves into the AWS pipeline (a follow-up card); until then the prod site is not updated by any workflow.

## What a run does

The decisions are small scripts in `tools/release/deploy/` that the workflow calls and `tools/release/deploy-workflow.test.mjs` runs against a stub `aws`.

| # | Job / step | What |
|---|---|---|
| 1 | `verify` | The tag is valid, the run is from `main`; the release record `/zuz/release/images/<tag>` is read as the non-prod CI role (`zuz-github-ci`, the only grant it needs: `ReleaseRecordRead`, T-0087). The record must name this tag and exactly the five repositories, each `sha256:<64 hex>`, and each digest must exist (`aws ecr describe-images --repository-name zuz/<app> --image-ids imageDigest=<digest>`). No record, or any error reading it: the run fails naming the tag and the parameter ("Run release.yml for that commit first"); there is no fallback to the tag. The compact `images` JSON is the job output `digests`. |
| 2 | `deploy` starts | Runs on the GitHub environment `staging` (no reviewers). |
| 4 | credentials | The staging-deploy role through GitHub OIDC, no access key anywhere: **`AWS_STAGING_DEPLOY_ROLE_ARN`** (T-0090: `zuz-github-staging-deploy`, T-0076, which trusts exactly one subject, `deploy.yml` on `environment:staging` from `main`, whether the run is by hand or called by `release.yml`; the check step refuses a run whose variable is unset or equal to `AWS_CI_ROLE_ARN`, so the job never falls back to the non-prod role), and `AWS_CI_ROLE_ARN` for `verify` only (which has no environment; that role reaches no prod role and, since T-0074, trusts only named workflows: here `deploy.yml` run from `main`; the subject shapes are inferred and verified by the owner before any apply). Terraform's providers then assume `zuz-deploy` in staging's account. Two regions (T-1309, repository variables): club-shared's calls (the release record, the source ECR, the previews' ECR login and state) run in `AWS_REGION`, club-shared's region; staging's calls (the `deploy`, `staging` and `record` profiles, ECS waits, `/zuz/staging/*`, the preview stacks' region via `TF_VAR_region`) run in `AWS_WORKLOAD_REGION`, `envs/staging`'s `region` (eu-west-1 by default, T-1308). `verify` also waits for every digest in the replica in `AWS_WORKLOAD_REGION` before anything rolls (T-1319), and fails naming the digest if one has not arrived. The AWS CLI steps use a profile chained to the same deploy role (`--profile deploy`); on staging the record writes use a third profile, `record` (`zuz-deploy-record`, rows 6 and 12). |
| 5 | checks | Before any AWS call, `needs.verify.outputs.digests` is checked again (the same shape) and written to `digests.auto.tfvars.json` (`{"image_digests": …}`) in the root; both plans below still pass `-var image_tag=<tag>`. Secrets and variables are present (`PAGER_ENDPOINT` must be an `https://` URL: the root takes `pager_endpoint` with no default and `modules/alarms` requires https). `check-account.sh` then proves that Terraform's account (`account_id` and `shared_account_id` in `TERRAFORM_VARS`), the CLI's `deploy` profile (built from `AWS_STAGING_ACCOUNT_ID`) and the repository variables all name the same accounts, before anything changes. |
| 6 | previous tag, order check, guarded set, in-progress mark | `/zuz/<env>/deployed-image-tag` is read through `deploy` (`none` on a first deploy). **Staging, the order check (T-1329):** `check-order.sh <tag> <previous tag>`, in the full-history checkout, refuses a tag whose commit is an ancestor of the deployed one, unrelated to it, or older than a deploy that died mid-way (`/zuz/staging/deploy-in-progress`, read through `deploy`); it passes a first deploy, a re-deploy and a descendant. A tag that is not one commit and a failed read of the mark are refused whatever the override says. Only an operator's dispatch of `deploy.yml` with `allow_rollback` and a `rollback_reason` (10 to 200 printable characters) overrides the order, and the step writes `rollback: <deployed> -> <new>, by <actor>: <reason>` to the job summary; the step reads only `inputs.allow_rollback`, which a called workflow (`release.yml`, pushed or dispatched by hand) never has, so a release run can never override: an older or unrelated release fails this step and its prod handoff is skipped, while a forward release passes. `terraform init`. **Staging only, the guarded-set check (T-0076 decision (e), T-0090):** the whole root is planned with the full plan's inputs (`guard.tfplan`, never applied) and `check-plan.sh --refuse-guarded` fails the run if the plan would create, update, replace or delete any of `zuz-deploy`, its policies, `zuz-deploy-record`, its policy or the boundary ("The guarded set" below). Then `/zuz/<env>/deploy-in-progress` is set to the tag, on staging through `zuz-deploy-record` (`--profile record`, `--type String`), through `deploy.sh`'s `RECORD_PROFILE` (`deploy` on prod, where the pipeline's build runs this). The mark comes after the check, so a refused deploy leaves no mark. It stays if the deploy dies later and is cleared only by the success record, so a record left by an earlier success is not trusted while a later deploy is unsettled. |
| 7 | migrate plan | A plan limited to `module.migrate` (`-target`), written to the job summary. `check-plan.sh` reads it as JSON and fails if it changes anything outside the module. |
| 8 | migrate apply and run | The targeted plan is applied (a new revision of the migrate task definition, running `zuz/migrate@<record's migrate digest>`), then `run-migrate.sh` verifies that revision runs exactly that digest (a tag or another digest is refused), starts it with `aws ecs run-task` and the network configuration from `terraform output migrate_task`, and waits (30 minutes at most). It **fails the deploy unless the container exits 0**. A failed `describe-tasks` is retried five times; if the script ends for any reason before the task stopped (polling gave up, the deadline, a cancelled run) it stops the task, so a re-run never starts a second migration beside a first. No service has been touched yet. |
| 9 | whole-root plan and apply | Planned after step 8, so the saved plan is not stale; shown in the job summary; the saved plan (`-out`) is what is applied, with no `-auto-approve`. This is the step that rolls the services. |
| 10 | stability | `check-services.sh`: `aws ecs wait services-stable` for each service in `terraform output ecs_service_names` (api, jit and worker per market, admin, console), then each service's deployments are polled (`describe-services`, every `ROLLOUT_POLL_SECONDS`, default 15, for at most `ROLLOUT_TIMEOUT_SECONDS`, default 900, one window for all services together, each looked at least once) until it has a single `COMPLETED` deployment, because the circuit breaker keeps the PRIMARY deployment `IN_PROGRESS` for a while once `services-stable` has returned (T-1563, run 49444327989). A `FAILED` rollout fails at once (a `ROLLBACK_*` state would too, but that branch is defensive: ECS reports `COMPLETED`, `FAILED` or `IN_PROGRESS` and none has been seen), and `IN_PROGRESS` (or a second deployment) still there when the window is spent fails, naming the last state seen. The whole step, waits and polling, is also capped at `STEP_BUDGET_SECONDS` (default 3300) from the script's start, which ends the polling early and says so (see Sessions). All three settings are whole numbers of seconds (0, or 1 to 999999, no leading zero; empty means the default; a poll interval of 0 is allowed and polls in a tight loop, tests use it). That single `COMPLETED` deployment's task definition runs only images `…/zuz/<repo>@<digest>` with the digest the record holds for `<repo>`, the repository parsed from the image, never the service name (the jit service is `zuz/api@<api digest>`); a tag, another repository's digest or a repository outside the five fails. The wait alone is not enough: the circuit breaker in `modules/ecs-service` rolls a failed task set back, and a rolled-back service is "stable" too. |
| 11 | smoke | `tools/smoke/index.mjs` for each market (the non-strict command in the next section; admin and the portal once, with the IL market), with `--expected-tag`; then once more against `https://api.<domain>` (`terraform output hosts`, key `api`; T-1174: the public API host of the apps and the token issuer, an alias of the IL API in phase 1; its record is created by the apply in step 9), API only. On failure the run fails and the message names the previous tag (or says there is none to roll back to). |
| 12 | record | Only when everything above passed: `aws ssm put-parameter --type String --overwrite` writes `/zuz/<env>/deployed-image-tag` (the tag) and `/zuz/<env>/deployed-at` (UTC time), then the in-progress mark is deleted. On staging all three go through `zuz-deploy-record` (`--profile record`, T-0090), the only role that may write staging's record (T-0089); a prod run of `deploy.sh` (the pipeline's) writes through `deploy`. The record stays `String`, never `SecureString`. |

A failure after step 9 ends with a summary that names the previous tag and how to roll back. A failure before it ends with "nothing rolled": the services were not applied, so there is nothing to roll back.

### Sessions

A role assumed from OIDC lasts an hour, and the CLI deploy-role profile is chained from it and cannot outlive it. The workflow therefore takes a new OIDC session before the migration, before the whole-root plan and apply, and before the service wait; each stretch (the migration is capped at 30 minutes) fits in one. A single stability wait is capped at 10 minutes per service by the CLI waiter. The session is exactly one hour: `max_session_duration = 3600` on `zuz-github-staging-deploy` (the role the workflow assumes) and on `zuz-deploy` (chained from it), and the workflow sets no `role-duration-seconds`, so `configure-aws-credentials` asks for its default, 3600 s. The waits run one after the other and the polling follows them, so unbounded they could add up (five services: 5 x 10 + 15 = 65 minutes, over the hour). `check-services.sh` therefore measures from its own start: each wait runs under `timeout` with what is left of `STEP_BUDGET_SECONDS` (3300 s, five minutes inside the session; at least 1 s), and the polling ends at the earlier of the end of the waits plus `ROLLOUT_TIMEOUT_SECONDS` (900) and the start plus 3300 s, each service looked at least once. When the budget, not the rollout window, ended the polling, the error says it was cut short by the step's budget. The worst case is about 3300 s plus the last looks and the image checks, inside the hour; the workflow step has no timeout of its own and the job's 150 minutes is unchanged. Opening a session just before the step takes seconds; if that ever grows, lower the budget.

## Why migrate first, and how the order is enforced

One `terraform apply` creates the new migrate task definition and rolls the services in the same run, and Terraform gives no way to run a task between two
resources of one apply. Two applies are needed, and the first must be unable to roll a service. So the migration is a **targeted apply of `module.migrate`**
(its task definition is the only thing that changes with the tag), then the task runs, then the whole root is planned and applied. Choices:

- The targeted plan is saved and applied as a plan, and its JSON is checked: any change to a resource outside `module.migrate.` fails the run before apply. A targeted
  apply is otherwise how a service could roll early, so the check is what makes the order a guarantee. If it trips (for example, a change to the secrets or network
  that the migrate module depends on is waiting on `main`), apply that change by hand first (`infra/terraform/README.md`), then run the workflow again.
- The whole-root plan is made after the targeted apply, because a plan saved before it would be stale and Terraform would refuse it.
- The migrate task runs the exact task definition revision it just verified (`zuz/migrate@<digest>`, T-0088), not "the latest".
- If the migration fails, no service has rolled; the schema may be partly ahead, which is safe: the steps are idempotent and re-runnable (`docs/setup/database.md`), and
  migrations are expand-only (`db/README.md`), so the running (old) services keep working on it.
- If a later step fails, the newer schema stays. Old and new images both run on it for the same reason.

The first apply of an environment (the Organization-created role, secrets not yet loaded, no ECS cluster) is not a deploy: do it by hand per `infra/terraform/README.md`.
This workflow needs the environment to exist, including the `migrate_task` and `ecs_service_names` outputs (the latter is added to the state by the first apply after T-0050).

## Roll back

Rolling back staging is the same workflow with the previous tag, dispatched by hand from main with the override (T-1329; without it the order check refuses an older commit): `gh workflow run deploy.yml --ref main -f environment=staging -f image_tag=<tag> -f allow_rollback=true -f rollback_reason="<why>"`, where `<tag>` is the tag the failed run printed. It proposes nothing to prod. That tag's release record still exists
(records are never overwritten or deleted, and release images are kept), so the rollback runs the digests it recorded (T-0088). Read the tag:
`aws ssm get-parameter --name /zuz/<env>/deployed-image-tag`; older values: `aws ssm get-parameter-history --name /zuz/<env>/deployed-image-tag`).
The migrate task runs again (nothing to do, it is idempotent), the services roll back to the old images, smoke runs. Migrations are expand-only, so the old
image runs on the newer schema; a **contract** migration ships one release after the code stopped reading the old shape, which is what keeps this true. If a deploy was stopped halfway by the circuit breaker, the services already
rolled themselves back; deploy again with the previous tag to make the SSM record and the Terraform state agree.

## Human steps (once)

These need an owner or admin; the workflow cannot do them. Nothing was verified against AWS or GitHub when the workflow was written.

1. **GitHub environment** (Settings, Environments). Create `staging` and restrict its deployment branches to `main`. It has no reviewers. There is no `prod` environment: prod's human gate is the AWS pipeline's approval (`docs/setup/prod-pipeline.md`).
2. **Repository variables** (Settings, Secrets and variables, Actions): `AWS_CI_ROLE_ARN`, **`AWS_STAGING_DEPLOY_ROLE_ARN`** (T-0090, `envs/shared` output `staging_deploy_role_arn`; set it last in the roll-out of `docs/setup/release.md`, "Roll-out of the staging deploy record": until it exists every staging deploy stops at its check step, before any AWS call), `AWS_SHARED_ACCOUNT_ID`, `AWS_STAGING_ACCOUNT_ID`, `AWS_REGION` (club-shared's region) and `AWS_WORKLOAD_REGION` (staging's region; T-1309), all from the variables table in `docs/setup/release.md` (the one with an `AWS_WORKLOAD_REGION` row). **Order:** apply `envs/shared` (with T-1309's `EcrReleaseReplicaDescribe` grant on the CI role) before setting `AWS_WORKLOAD_REGION`: `verify` describes images in the replica, and without the grant every deploy fails with AccessDenied. Once it is unset or not a region name, deploy, deploy-web and preview stop at a check step naming it. The handoff's three are in `docs/setup/prod-pipeline.md`.
3. **Environment variable `TERRAFORM_VARS`** on the GitHub environment `staging`: the root's required Terraform variables as HCL, one per line, no secrets
   (`account_id`, `shared_account_id`, `hosted_zone_id`, `ecr_registry`, `preview_ecr_registry`, `locked_backup_vault_arn`, and any default you override, such as `domain`). To fund hosted loads through Crowded (T-1480), add `provider_funding = "crowded"` and `crowded_ach_hold_days = 3` (owner decision F4; the variable has no default and the plan refuses `crowded` without it) only after the five `crowded-*` containers hold values (`docs/setup/secrets.md`) and T-1483 is on `main` and deployed: do not set `provider_funding = "crowded"` before then, because without T-1483 `partner-recon` fails every night in both markets. Prod also states `crowded_binding`, `"sandbox"` or `"live"` (T-2299): it has no default and the plan refuses `crowded` without it; staging is always `sandbox` and needs no line. Where one market is built and its worker is to cover the institutions of both, add `institution_markets = ["il", "us"]`; the plan refuses it where `markets` builds both. Changing `provider_funding` later redeploys both workers together (G1). Staging's `TERRAFORM_VARS` carries two registries (T-1319): `ecr_registry` is the eu-west-1 replica host (`envs/shared` output `ecr_replica_registry`), where the services pull release images, and `preview_ecr_registry` is club-shared's source registry (output `ecr_registry`, in `AWS_REGION`'s region), which the preview stacks pull `zuz-preview/*` from (previews are not replicated). The same two go in the repository variable `TERRAFORM_VARS_STAGING` (`docs/setup/release.md`). The workflow writes it to `deploy.auto.tfvars`; `image_tag` is passed on the command line and wins. Never put `image_digests` in it: the workflow writes that from the release record (`digests.auto.tfvars.json`, which loads after `deploy.auto.tfvars` and wins).
4. **Environment secret `PAGER_ENDPOINT`** on `staging` (prod's lives in SSM, read by the pipeline's deploy build: T-0096): the pager integration's `https://` URL (both roots take `pager_endpoint` with no default and `modules/alarms` requires https). The workflow passes it as `TF_VAR_pager_endpoint` and refuses to start without it. Set it on the environment `staging` as before; no repository-level copy is expected to be needed, because the documentation says a secret can be passed by name even when it only exists in the environment (T-1559; unproven until a real release run). **Conditional owner step, only if the first release run still shows `PAGER` empty at that check:** the fallback is a repository secret named `PAGER_ENDPOINT` with the same value (the environment's value wins where both exist). Do not do this by default and do not use `secrets: inherit`. A repository secret is readable by every workflow on every branch, including pull-request jobs, which weakens the isolation the `staging` environment (branch rule `main`) gives the value, so using the fallback is an owner decision. The better alternative, as a possible follow-up card, is to stop passing the endpoint through GitHub: read it from SSM through the staging-deploy role's OIDC session, as prod does (its endpoint lives in SSM, read by the pipeline's deploy build). Keep the environment's deployment branches restricted to `main`; `release.yml` runs only from `main`, and the staging-deploy role's trust (`zuz-github-staging-deploy`: this file, `environment:staging`, `main`) is unchanged.
   **Confirm the pager subscription (T-1544).** SNS subscribes the pager to the `<env>-pages` topic as an `https` endpoint and delivers nothing until the endpoint confirms: SNS first posts a `SubscriptionConfirmation` message to the URL, and the endpoint confirms by opening the `SubscribeURL` in that message. Some pagers do it by themselves; the apply does not wait for it either way (`endpoint_auto_confirms = false` in `modules/alarms`; with `true` the provider waits `confirmation_timeout_in_minutes`, default 1, and fails: staging's first apply failed with "waiting for SNS Topic Subscription confirmation: timeout" on a pager that did not confirm). After the first apply of an environment, open the `SubscriptionConfirmation` request in the pager integration's inbox or event log, copy its `SubscribeURL` and open it in a browser (or `aws sns confirm-subscription --topic-arn <the pages topic ARN> --token <Token from the message>`). Check it took: `aws sns list-subscriptions-by-topic --topic-arn <ARN>` shows the real subscription ARN instead of `PendingConfirmation`. Until then no page reaches the pager. A subscription that Terraform marked tainted (the failed first apply) is replaced by the next apply, which sends a new confirmation request: confirm that one, not the old message. Changing `pager_endpoint` makes a new subscription and so a new confirmation. If an apply failed while waiting for the confirmation (the setting before T-1544), the subscription is tainted in state; once it has been confirmed, run `terraform untaint module.alarms.aws_sns_topic_subscription.pager` before the next plan, so the plan updates it in place instead of replacing a working subscription with a pending one.
   **One pager address everywhere Terraform reads it (T-1724).** `envs/staging` takes the address as the variable `pager_endpoint`. The deploy workflow passes the environment secret `PAGER_ENDPOINT` as that variable, and a first apply from a person's computer takes it from that person's tfvars; for prod the second source is the SSM parameter `/zuz/prod/pipeline/pager-endpoint`. The address typed for a first apply from a computer must be exactly the `PAGER_ENDPOINT` value of the same environment. If the two differ, the next deploy's whole-root apply unsubscribes the confirmed subscription and subscribes the other address; the new subscription is `PendingConfirmation` until someone opens the `SubscribeURL` in the confirmation message sent to that address, and no page is delivered meanwhile. A subscription that was never confirmed cannot be unsubscribed; SNS drops it after 48 hours. After any deploy that changes the subscription (or any apply by hand), read the one count `aws sns get-topic-attributes --topic-arn <topic-arn> --query 'Attributes.SubscriptionsConfirmed' --output text`: `1` means the pager is confirmed, `0` means it is not, so open the new confirmation message as above and read the count again.
5. **Deploy roles.** `zuz-deploy` exists in each member account once the root was applied by hand (it is `PowerUserAccess` plus IAM on `zuz-*` roles, so it already may
   `ssm:PutParameter` on `/zuz/<env>/*`, run ECS tasks and pass the migrate execution role). **Prod:** `zuz-deploy` in the prod account trusts only the prod CI role, and that role trusts no GitHub subject: after the cut-over only the pipeline's deploy build may assume it (T-0078, T-0096), so GitHub has no prod path. **Staging (T-0076, T-0089, T-0039, T-0090):** staging's `zuz-deploy` may be assumed by `zuz-github-ci` (previews from pull requests, `deploy-web.yml`, `verify`'s role), the prod CI role (the pipeline's soak gate reads staging's record) and `zuz-github-staging-deploy` (this workflow's job). Staging's **`zuz-deploy-record`**, the only role that may write `/zuz/staging/deployed-image-tag`, `deployed-at` and `deploy-in-progress`, may be assumed by `zuz-github-staging-deploy` alone; `zuz-deploy` carries an explicit deny of those writes and of every change to `zuz-deploy-record` (`zuz-deploy-guard`), cannot edit itself, its policies or the boundary (T-0039), and the organization SCP denies the writes to every principal in a member account except `zuz-deploy-record` (`ProtectStagingDeployRecord`). So a pull-request job, which still reaches `zuz-deploy`, can disturb staging but cannot write the record the soak gate reads. Not yet: none of this binds until the roll-out in `docs/setup/release.md` is applied. `docs/setup/release.md`, "Two CI roles", lists the limits with the roll-outs (they need an AWS admin and a fixed order).
6. Actions minutes (a run with none fails every job at once).

## No record, no deploy (T-0088)

`verify` never falls back to the tag. A missing record, an unreadable one (`AccessDenied`, for example `envs/shared` not yet applied with
T-0087's `ReleaseRecordRead`), a record of another tag, other keys, a malformed digest or a digest not in ECR each fail the run with a
message naming the tag and `/zuz/release/images/<tag>`, before anything changes. This is deliberate: `release.yml` writes the record only
after every image passed its scan gate, so a release that failed a gate (its images pushed, no record) must never be deployable; an
immutable repository does not make such an image safe. The roots and the workflow ship together, so no deploy plans without digests.

**Roll-out (owner):** apply `envs/shared` with T-0087's grants before the first deploy (`docs/setup/release.md`, "The release record");
deploy only tags whose `release.yml` run is green and printed its digests. If a deploy says "Run release.yml for that commit first", do
that (or pick a tag whose release finished).

Prod: GitHub has no prod path (T-0079). Prod's own path to the digests is the AWS pipeline's deploy build (T-0096): it reads `/zuz/release/images/<IMAGE_TAG>` after assuming
`zuz-github-ci-prod`, which lives in club-shared next to the record and already holds `ReleaseRecordRead` (T-0087), so no cross-account
parameter sharing (which Standard-tier parameters do not support) is needed.

## The guarded set (T-0076 decision (e), T-0090)

Staging's `zuz-deploy-record` and its policy, `zuz-deploy` and its policies (`zuz-iam-scope`, `zuz-deploy-guard`, the
`PowerUserAccess` attachment) and the permissions boundary `zuz-deploy-boundary` are the guarded set. `zuz-deploy`, which this
workflow's Terraform runs as, is denied every change to them (T-0089, T-0039), so they are created and changed only by an operator
apply of `envs/staging` (`-var assume_role_name=OrganizationAccountAccessRole`, `infra/terraform/README.md`). **The rule: when a
change to the guarded set merges, an operator applies `envs/staging` before the next deploy.** Until then every staging deploy stops at
the step "Refuse a deploy that would change the guarded set", which comes after `terraform init` and before the in-progress mark, the
migration and anything else that changes:

```
Error: This deploy would change the guarded set (aws_iam_role_policy.deploy_guard[0]). An operator applies envs/staging first (infra/terraform/README.md); then run this workflow again.
```

Nothing was migrated, rolled or marked: apply `envs/staging` as an operator (read its plan: the guarded addresses named in the error
should be the only surprises), then run the deploy again. The check matches a resource by type and name in the root module at any
index (`check-plan.sh` lists the addresses; a test fails if one of them no longer exists in `envs/staging`). Because it compares the
plan with the live roles, it also stops a deploy when someone changed a guarded role outside Terraform (for example `zuz-deploy-record`'s
trust): the operator apply reverts that, after the operator has looked at who made the change (CloudTrail). Prod has no such step: prod's deploy role is not guarded yet, and GitHub no longer reaches it.

## Staging's admin console always runs (T-1499, owner answer 8)

Staging's admin console needs no VPN: it has no IP gate and no `ADMIN_VPN_CIDRS` setting (a stale value in the environment is ignored), and
`envs/staging` always runs it, one task scaling 1 to 2. So the stability wait (step 10 in the table above; `aws ecs wait services-stable`) always
has a task to wait for.

Since T-1500 (owner answer 8, no VPN) the console is at `https://admin.<domain>` on the public load balancer, behind its WAF (the managed rules and the
global per-address limit, a tighter per-address limit of 100 requests per 5 minutes on `/auth/`, and an optional country allow-list,
`admin_allowed_countries`, empty by default), and staff sign in with a Zuz staff passkey. There is no Client VPN, no Identity Center SAML provider and no
`identity_center_saml_metadata` variable any more; an existing environment's apply destroys the endpoint, its subnets and the provider, and the internal
admin load balancer (the console's record moves to the public one).

**Owner step before that apply, only where the internal admin load balancer exists (T-1500).** `deletion_protection` is on by default in both roots, and AWS refuses to
delete a protected load balancer, so the apply would stop partway at `module.admin_alb`. Turn the protection off on that one load balancer first, as a one-time
console or CLI step by the owner, never from a session: `aws elbv2 modify-load-balancer-attributes --load-balancer-arn <arn of <env-name>-admin>
--attributes Key=deletion_protection.enabled,Value=false` (the internal one named `zuz-<env>-admin`, not the public `zuz-<env>`). Do not set the root's
`deletion_protection` variable to false for this: it is one switch for the database and every other load balancer too. The plan then shows the
destroy (state drift on that attribute is expected and harmless: the resource is being removed). A fresh environment, whose first apply never builds
that load balancer, needs nothing. Check first with `aws elbv2 describe-load-balancers --names zuz-<env>-admin`. The load balancer appends the connecting address to `X-Forwarded-For`
(`xff_header_processing_mode = "append"`), which the console's last-entry rule relies on. The smoke check `admin-public-sign-in` replaces
`admin-closed-outside-vpn`: it now proves the sign-in page and its security headers, and that a request with no session is sent to sign-in.

Staff sign-in on staging needs the staff passkey binding (T-1497): the api and worker run `STAFF_AUTH_PASSKEY=webauthn` on `admin.<domain>` (the config accepts only `admin.staging.zuzime.com` there, so any other staging domain fails at boot), and the console calls the IL API through the internal load balancer, which now admits the admin service too.

**What you do:** nothing; there is no switch to flip. T-1561's earlier hold (desired count 0, scalable target held at 0 to 0 while the VPN list was empty)
is gone: the first staging deploy after T-1499 shows the admin service's scalable target moving 0 to 1 and 0 to 2 in the whole-root plan, in place,
and the migrate-only plan and the guarded-set check do not see it.

## A stuck deploy-in-progress mark

A deploy that dies after the mark (step 6) leaves `/zuz/<env>/deploy-in-progress`, and the pipeline's soak gate refuses staging while it stands.
On staging the normal way to clear it is **a successful staging deploy**: its record step deletes it through `zuz-deploy-record` (a
rollback deploy of the previous tag counts). An operator's `aws ssm delete-parameter` is refused while T-0089's SCP statement
`ProtectStagingDeployRecord` stands: an SCP binds every principal in the member account, `OrganizationAccountAccessRole` included, and
only `zuz-deploy-record` is exempt (and only `zuz-github-staging-deploy` may assume it). When the marker is stuck and no staging deploy
can succeed (OIDC broken, or the guarded-set check refusing until an operator apply that cannot be made):

1. a reviewed pull request to `envs/shared` removes or relaxes `ProtectStagingDeployRecord` (for example, exempting
   `OrganizationAccountAccessRole` in the staging account), applied from club-shared, the organization's management account, which SCPs
   do not bind;
2. an operator in the staging account deletes `/zuz/staging/deploy-in-progress` (`aws ssm delete-parameter`) after checking what
   state staging is in;
3. a second reviewed pull request reverts the SCP change, applied the same way;
4. the operator confirms in the organization CloudTrail the `UpdatePolicy` calls, the `DeleteParameter` and who made each.

Every step is a reviewed change or an API call in the organization trail, so the whole sequence is audited; the SCP is relaxed only
between steps 1 and 3. On prod (no SCP statement), delete the parameter only after checking what state prod is in.

## Not covered

- The workflow checks that the record's images exist, not that the release's scan gate passed (a failed gate leaves its image in ECR, though the
  record is written only after every gate passed, so a record's digests passed it). Deploy only a tag whose `release.yml` run is green.
- Blue/green traffic shifting. Services roll in place (min 100 percent, max 200 percent) behind the circuit breaker.
- `--strict` smoke: see the next section.
- A stale `deploy-in-progress` mark: see "A stuck deploy-in-progress mark" below.
- Credentials: see Sessions above.

## Smoke test of a deployed environment

`tools/smoke` (T-0051) answers one question after a deploy: does this environment work. It is plain Node (22 or later, no install step).
It talks to the environment over HTTPS only, sends GET, HEAD and deliberately invalid requests, and never creates data. It stops at the
first failure, names the check and exits 1.

### Run it

A command that can pass today (the tag and OpenAPI checks skip, and the console check is left out until a console image is deployed: it serves `/healthz` since T-0047):

```sh
node tools/smoke/index.mjs \
  --base-url https://api-il.staging.<domain> \
  --jit-url https://jit-il.staging.<domain> \
  --admin-url https://admin.staging.<domain> \
  --web-url https://app.staging.<domain>
```

The strict gate the card aims at, which **cannot pass today**:

```sh
node tools/smoke/index.mjs --strict \
  --base-url https://api-il.staging.<domain> --jit-url https://jit-il.staging.<domain> \
  --admin-url https://admin.staging.<domain> --console-url https://console.staging.<domain> \
  --web-url https://app.staging.<domain> --openapi-url https://api-il.staging.<domain>/<openapi path> \
  --expected-tag sha-0123456789ab
```

It fails today for two reasons, each a follow-up: `api-tag` skips because the API reports no deployed tag; and `openapi-operations`
has no document to read because the API serves none. `console-healthz` passes once the console image from T-0047 is deployed.
`webhook-bad-signature` also skips (so fails under `--strict`) while the flags `institutions.usBanking` and `wallet.enabled` are both off, their default.
Do not wire `--strict` into a deploy gate until those land.

`--base-url` is the API host and is the only required option. Every option has an environment variable, and a flag wins over it:

| Option | Variable | Meaning |
|---|---|---|
| `--base-url` | `SMOKE_BASE_URL` | the API host (`https://` origin) |
| `--jit-url` | `SMOKE_JIT_URL` | the card-authorisation host |
| `--admin-url` | `SMOKE_ADMIN_URL` | the admin host (public since T-1500): the sign-in page and a sessionless request |
| `--console-url` | `SMOKE_CONSOLE_URL` | the institution console host |
| `--web-url` | `SMOKE_WEB_URL` | the parent portal host |
| `--openapi-url` | `SMOKE_OPENAPI_URL` | where the environment serves its OpenAPI document |
| `--expected-tag` | `SMOKE_EXPECTED_TAG` | the image tag the deploy just rolled out (`sha-<12 characters>`, `docs/setup/release.md`) |
| `--webhook-path` | `SMOKE_WEBHOOK_PATH` | the webhook route used for the bad-signature check, default `/v1/webhooks/crowded` |
| `--strict` | `SMOKE_STRICT=1` | a skipped check counts as a failure |
| `--allow-local` | `SMOKE_ALLOW_LOCAL=1` | accept `http://` for localhost, 127.0.0.1 and [::1] only (the unit tests; a developer's machine) |

Output is one line per check, `PASS`, `SKIP` or `FAIL`, then a summary. `http://` is refused for every other host, as are URLs with a
user name or password. A check whose URL was not given is skipped. `--strict` and every URL stop a skipped check from hiding a missing host. The TLS check connects
directly with `node:tls` and does not go through an HTTP proxy.

### The checks

| Check | What it does | What a pass means |
|---|---|---|
| `api-status` | `GET /v1/status` on the API host | 200, and the five capabilities (`wallet`, `card`, `p2p`, `fx`, `payouts`) each read `ok`, `degraded` or `off`. A flag that is off is not a failure; a broken body or a non-200 is. |
| `api-tag` | compares `--expected-tag` with the tag the API reports | the running build is the one just deployed. See Deviations: the API reports none today. |
| `openapi-operations` | fetches `--openapi-url` and counts operations (paths times methods) | the served document has as many operations as `contracts/openapi.yaml` in this checkout. Run it from the commit that was deployed. |
| `api-tls-modern` | four `node:tls` handshakes against the API host: `minVersion: TLSv1.3`; TLS 1.2 only, offering only the four ECDHE AES-GCM suites; TLS 1.2 only, offering only CBC and RSA-key-exchange suites; `minVersion: TLSv1`, `maxVersion: TLSv1.1` | TLS 1.3 is negotiated; TLS 1.2 completes with an ECDHE AES-GCM suite (Android 7 to 9 have no TLS 1.3); the CBC-only TLS 1.2 offer is refused with a handshake-failure alert; TLS 1.1 and lower are refused with either server alert, protocol_version (70) or handshake_failure (40; an ALB may send either). The load balancers' `ELBSecurityPolicy-TLS13-1-2-Res-2021-06` is what makes these true (T-1541). An ALB answers a hello that shares no cipher by closing the TCP connection with no TLS alert, and node reports that as `Client network socket disconnected before secure TLS connection was established` (code ECONNRESET; release run 49444327989 failed on it, T-1564). On either refusal probe (weak cipher, TLS 1.1 and lower) such a close counts as the refusal only when a control proves the host was answering: the check repeats the strong TLS 1.2 offer at once and the close is accepted only if that completes with an allowed cipher. If the control fails, times out or negotiates a cipher outside the policy, the check fails naming both errors (the close could not be told apart from a network failure); the PASS line then says which probe was refused by a close. Any other error on a refusal handshake (DNS, connect refused, timeout, certificate, a local cipher or protocol error) is a failure with no control: it does not show the version or cipher is refused, and a weak or old handshake that completes is a failure. Which refusal the real ALB gives the TLS 1.1 probe (alert 70, alert 40 or a silent close) is not yet observed; all three pass. The control cannot tell the load balancer's policy apart from a middlebox, or a one-off reset, that closes only an unusual hello while the strong offer still completes; the policy itself is pinned in Terraform. |
| `jit-health` | `GET /v1/status` on the JIT host | 200 with `{"role":"jit","status":"ok"}`: the process is the authorisation role, not a second API. |
| `admin-public-sign-in` | resolves the admin host, then `GET /auth/sign-in` and `GET /` with no session (T-1500: the console is on the internet behind the WAF, so "closed from outside" is no longer true) | the name resolves; the sign-in page answers 200 with the security headers (`Strict-Transport-Security` of at least 180 days, `X-Content-Type-Options: nosniff`, frame protection, a `Content-Security-Policy`); and `GET /` without a session is a redirect (302, 303, 307 or 308) to this host's `/auth/sign-in`, or a 401, with a small body, never a 200 page. A 403 fails and says the WAF refused this runner (a country allow-list that omits it, or a rate rule), or the listener has no rule for the host; so does a name that does not resolve, a connection that fails or times out, a missing header, or any other status. |
| `console-healthz` | `GET /healthz` on the console host | 200. |
| `web-security-headers` | `GET /` on the web host | `Strict-Transport-Security` with max-age of at least 15552000 (180 days); `X-Content-Type-Options: nosniff`; frame protection (`X-Frame-Options` DENY or SAMEORIGIN, or a CSP `frame-ancestors`); a `Content-Security-Policy` header. A failure lists every missing one. The list is the floor for a site that serves pages; it does not judge the CSP's content. |
| `webhook-bad-signature` | POSTs one forged delivery (a wrong signature) to `--webhook-path`, after checking the path stays on the API origin | exactly 401 with problem code `invalid_signature`. The closed route (flags `institutions.usBanking` and `wallet.enabled` both off, their default: 429 `RATE_LIMITED`, title `US banking is not available`, before it looks at the signature) is a SKIP, and so are a 404 (a wrong path) and a 403 with no problem code (the edge refusing a caller outside the provider allow-list, which covers the path with and without `/v1`, T-1934), because no refusal was proven. A 2xx or any other answer fails. That a refused delivery claims no event id (T-0207) is not visible from outside and is proved by the API's own tests, not here. |
| `money-route-needs-auth` | `GET /v1/accounts` with no bearer | 401. |

### What it can and cannot do to the environment

- The client has no PUT, PATCH or DELETE. A POST goes through one function reserved for invalid requests, and `smoke.test.mjs` records
  every request the suite makes and fails on anything else.
- It sends no credential: the client refuses an `Authorization`, `Cookie`, `X-Api-Key` or similar header, so nothing it sends can authenticate.
- The forged webhook is the one request with a side effect, and only when the route is live (flag on): the API keeps a record of
  the refused delivery for forensics (`ops.inbound_rejected`: a hash, never the body). It is not an event and moves no money.
  With both flags off the route answers 429 and stores nothing.

### Deviations from the card (T-0051)

- **The API reports no deployed tag.** `GET /v1/status` returns the capabilities and an optional incident only, and nothing sets a
  version header. `apps/api` is outside the card's files, so the tag check reads `x-zuz-version` or a `version` or `tag` field in the
  status body if the API ever sends one, and otherwise SKIPs with that message (a failure under `--strict`). A follow-up should
  have the API return its `IMAGE_TAG`.
- **The API serves no OpenAPI document.** The same reasoning: `openapi-operations` needs `--openapi-url`, and skips without it.
- **The console serves `/healthz`** (T-0047: 200 only when `CONSOLE_ENVIRONMENT` and `CONSOLE_API_URL` are valid), so `console-healthz` passes against a deployed console image.
