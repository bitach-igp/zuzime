# infra/preview — preview environment per pull request (T-0010)

**Add the `preview` label to a pull request to get a preview environment** (T-1384: previews cost Actions minutes and AWS spend, so a PR without the label has none). Removing the label, or closing the PR, destroys it if a state object `preview/pr-<n>.tfstate` exists; a PR with no preview is skipped silently.

One Terraform root, applied once per PR by `.github/workflows/preview.yml`, that stands up on the
**staging** cluster:

| Piece | What |
|---|---|
| `api` service | 1 Fargate task (0.5 vCPU / 1 GB) on this PR's `zuz/api:pr-<n>-<sha>` image |
| `worker` service | 1 task on `zuz/worker:pr-<n>-<sha>` |
| Database | `preview_<n>` on the shared staging RDS instance, owned by `club_app`, dropped on close |
| Hostname | `preview-<n>.staging.zuz.example` → staging ALB, host-header rule priority `1000 + n` |
| Providers | `PROVIDER_MODE_DEFAULT=sim`: every port binds to its simulator |

Each PR has its own state object (`preview/pr-<n>.tfstate`) in the shared state bucket. The root
reuses `infra/terraform/modules/ecs-service` unchanged and reads every staging fact (cluster,
listener, RDS address, secret ARNs, …) from the SSM parameters `envs/staging` exports under
`/zuz/staging/preview/`, so previews never open the staging state file.

## Why the database is created by an ECS task and not the `postgresql` provider

Three options were considered:

1. **`cyrilgdn/postgresql` provider** — declarative and tidy, but the provider connects from
   wherever `terraform apply` runs. The staging RDS instance has no public endpoint and lives in
   isolated subnets, so a GitHub runner cannot reach it without a bastion, VPN or self-hosted
   runner inside the VPC. Adding any of those just for previews widens the database's attack
   surface (spec §9: RDS in private subnets, no 0.0.0.0/0).
2. **Neon-style branch** — would mean a second database vendor for previews only, with a schema
   that may drift from RDS Postgres 16; the spec names RDS as the database.
3. **A one-off Fargate task running `psql`** (chosen) — `scripts/preview-db.sh` runs the staging
   `db-tool` task definition (the release's own `zuz/migrate` image, which carries `psql`, by the same digest as the migrate task since T-1558, so it
   follows the releases; public ECR is not reachable from the private subnets, `docs/setup/release.md`, T-1546) in the private subnets with the
   RDS-managed master secret injected by ECS. The runner only calls `ecs:RunTask` and waits. No
   database credential ever reaches the runner, the Terraform state or a log line. A
   `null_resource` with a destroy-time provisioner drops the database `WITH (FORCE)` on PR close.
   The create step is idempotent (`WHERE NOT EXISTS … \gexec`), so a re-run after a failed apply
   is safe.

## How the database is migrated (T-1556)

`null_resource.database` (or `standing_database`) only creates an EMPTY database. `null_resource.migrate` then runs staging's migrate task
(`zuz-staging-migrate`: `db/prepare.mjs` on the release's `zuz/migrate` image, the one `terraform output migrate_task` describes in
`envs/staging`) through `scripts/preview-db.sh migrate`, and the api and worker `depend_on` it, so no service starts, or rolls to a new image,
before the schema is there. The script is the db-tool pattern: it assumes staging's `zuz-deploy` (so the ECS calls need no grant on the
shared-account preview roles), runs the task on the migrate task's own subnets and security group, waits, and fails the apply unless the
container exits 0 (a wait that gives up stops the task).

- **Which database.** The task's default `PGDATABASE` is staging's REAL database (`club`). The only override is the container environment
  `PGDATABASE=<preview db>`; the script refuses (exit 2, before any AWS call) every name but `preview_app` and `preview_<digits>` and any task
  definition family that does not end in `-migrate`, and stops the task if ECS's response does not echo the override.
- **When (T-1566).** Not on the api/worker image tag: the task runs the RELEASE's migrate image, so that tag says nothing about it, and the same
  image against a database it already migrated applies nothing new (about 5 minutes for no change). `null_resource.migrate` re-runs when its
  outcome could differ: on the first apply; when the database is new or was replaced (`database_id`, the id of `null_resource.database` or
  `standing_database`: a recreated database is empty); when the database name changes; when `db_content` changes, a sha256 that Terraform
  computes from the checkout over every file under `db/` (migrations, `atlas.sum`, `prepare.mjs`, `roles.sql`) and `tools/migrate/Dockerfile`; and
  when the task's wiring changes (cluster, family, subnets, group, region, role). It is its own resource, with neither `prevent_destroy` nor a
  destroy provisioner: replacing it changes no database, and the standing database's resource (create only, `prevent_destroy`,
  `ignore_changes = [triggers]`) is untouched. A failed run taints it, so the next apply runs it again.
  - **Why not the image digest.** The family is all this stack reads (the revision is not exported), and a digest would not help: `release.yml`
    labels every image with its commit, so `zuz/migrate`'s digest changes on every release whatever changed, and a digest trigger re-runs about
    as often as the tag did. The hash is of the content the image is built from. It covers all of `db/` (a superset of the build context, which
    skips only `*.test.ts`): an edit to a README under `db/` costs one extra, harmless run; a missed one would leave the schema behind. A `COPY`
    source added to `tools/migrate/Dockerfile` must be added to `local.migrate_content_hash` (`tools/preview-migrate-trigger.test.mjs` fails
    until it is).
  - **The one lag.** The task runs the release that is current when the apply runs. A push to main that adds a migration is deployed before its own
    release is (the release takes minutes longer), so that apply migrates with the PREVIOUS release and the new migration reaches the preview
    only with a later run. Before T-1566 the next push healed it by accident (every tag re-ran the task); now nothing does until `db/` changes
    again, except the automatic run (T-1583): once that release has deployed to staging, `release.yml`'s `remigrate-preview` job compares the tag
    staging ran before with the one just deployed and, if `db/` or `tools/migrate/Dockerfile` changed, dispatches `preview-app` on `main` with
    `remigrate=true` (it applies with `-replace=null_resource.migrate`; a push never does) and follows that run. The automatic run can be
    superseded by a later push: `preview-app` keeps one pending run per concurrency group, and a push to `main` that arrives while another run is in
    progress cancels the pending dispatched run for one that does not remigrate. The job warns when it sees that (or a failed run, or an outcome it
    could not see; it fails open, so the release stays green). The by-hand run (Actions, `preview-app`, Run workflow, tick `remigrate`) is
    only needed if the automatic run did not happen, was superseded or failed.
    A per-PR preview heals when the PR's own `db/` changes (merging main into it does).
    If the standing preview's api exits with `relation "..." does not exist` after a migration merged, look at the release run's
    `remigrate-preview` job first, then run it by hand.
    `preview-app.yml` says so on the run: on a push it compares the pushed commits with `db/` and `tools/migrate/Dockerfile` and, when they changed
    (or the comparison cannot be made), emits a `::warning::` and a job-summary line naming the `remigrate` run and that the release dispatches it
    itself; the "Wait for the api to answer" failure message says the same.
  - **After a manual database drop.** Only a person drops `preview_app`. `standing_database` ignores its triggers, so it is not re-created by
    itself either: run the same `remigrate` after re-creating it by hand, or the new database stays empty.
- **Which migrations.** The release's image, not the PR's own: the task holds the master credentials, so a pull request's code must not run
  there. A migration that landed after the last release reaches a preview with that release (the staging deploy updates the task definition).
- **Roles.** `prepare.mjs` sets the service roles' passwords from the same secrets as staging and re-runs `roles.sql` (idempotent), which is how
  `club_app` can log in to the preview database with `PGPASSWORD`. Two runs at the same moment can fail on `tuple concurrently updated` while
  altering a role. That includes a preview migrating while a staging release runs its own migrate task: the staging release can be the one
  that fails, and may need a re-run too. Re-run whichever workflow failed.
- **Time limit.** `aws ecs wait tasks-stopped` gives up after about 10 minutes (100 polls, 6 seconds apart). The script then stops the task,
  which can be partway through a migration. That is acceptable on a preview database: the migrations are idempotent and the next apply runs
  the task again.
- **Plans.** On a run where nothing above changed, `null_resource.migrate` is not in the plan: the apply only rolls the api and worker to the
  new image (`0 added, 2 changed`-sized, no `local-exec` lines). When it is replaced, the api and worker `depend_on` it, so the `ecs-service`
  module's data sources (`aws_region`, the policy documents) are read at apply time and the plan also lists in-place updates of the services' IAM
  roles and policies beside the image change. Expected; nothing is replaced or destroyed by it. The first apply after T-1566 replaces it once
  (its triggers lost `image_tag` and gained `database_id` and `db_content`).
- **Access.** Nothing new in `modules/oidc`: `zuz-github-ci` and `zuz-github-preview-app` only assume `zuz-deploy`, whose `PowerUserAccess`
  already covers `ecs:RunTask` (the staging deploy runs this task the same way, `tools/release/deploy/run-migrate.sh`).

## How the app gets its database password

`DATABASE_URL` is `postgres://club_app@<host>:5432/preview_<n>?sslmode=require` with **no
password**. `PGPASSWORD` is injected by the ECS secrets integration from the staging secret
`zuz/staging/db-app-password`. node-postgres and libpq both fall back to `PGPASSWORD` when the
URL carries none, so the password stays in Secrets Manager only.

Assumptions on the application side (owned by other task cards):

- `club_app` exists on the staging instance with its password in that secret (T-0005 roles).
- The api and worker images do NOT migrate on boot (T-1556: the boot-time migrate switch the stack used to set had no reader in any code and is gone). The database is
  prepared by staging's migrate task, see "How the database is migrated" below.
- `apps/api/Dockerfile` and `apps/worker/Dockerfile` build the two images; the api exposes
  `GET /v1/status` on port 3000 (public, the load balancer health check and the deploy workflows' wait; there is no `/healthz`, T-0063, T-1565) and serves the OpenAPI paths under `/v1`.

## GitHub configuration

Repository **variables** (not secrets; the OIDC role is the only credential):

| Variable | Value |
|---|---|
| `AWS_CI_ROLE_ARN` | `ci_role_arn` output of `infra/terraform/envs/shared` |
| `AWS_SHARED_ACCOUNT_ID` | club-shared account id |
| `AWS_STAGING_ACCOUNT_ID` | `member_account_ids.staging` output of `envs/shared` |

The workflow runs on `pull_request` `opened` / `synchronize` / `reopened` (build, apply, comment,
Schemathesis) and `closed` (destroy, delete the state object). Fork PRs are skipped because they
cannot mint an OIDC token. One concurrency group per PR serialises applies and never cancels an
apply mid-flight (a cancelled apply would leave the state lock held).

## Running it by hand

```
cd infra/preview
terraform init -backend-config=backend.hcl -backend-config="key=preview/pr-123.tfstate"
terraform apply -var pr_number=123 -var image_tag=pr-123-abc1234 \
  -var staging_account_id=… -var shared_account_id=…
terraform destroy …  # same vars
```

You need an Identity Center session in club-shared that may assume `zuz-deploy` in staging,
plus `aws` and `jq` on PATH for the database script.

## The standing instance (T-1481)

Beside the per-PR stacks the same root plans one standing API: `-var standing=true` and no `pr_number`
(exactly one of the two; the other combinations fail validation). It runs `APP_ENV=preview` with
simulators for every vendor at `preview.<staging domain>` (listener priority 999), as services
`zuz-preview-app-api` and `zuz-preview-app-worker`, tagged `Preview = standing` instead of
`PullRequest`, with `PREVIEW_INSTANCE=app` instead of `PREVIEW_PR`. Only the standing instance sets
`PROVIDER_AUTH_PASSKEY=webauthn`, `AUTH_RP_ID=app.zuzime.com` and `AUTH_ORIGINS=https://app.zuzime.com`:
the relying party the `preview` builds use (owner decision 2026-12-13). The API accepts that rpId only
under `APP_ENV` development, preview or test; staging and prod keep exactly one rpId each, and the
per-PR stacks get none of the three keys. The tag, the state key and the deploy workflow are T-1482's (below).

**Its database is never dropped.** `preview_app` is created by `null_resource.standing_database` (create
provisioner only, `prevent_destroy = true`, `ignore_changes = [triggers]` so a new script hash or db-tool
task definition neither replaces it nor fails later runs), and `preview-db.sh drop` of `preview_app`
exits 2 before any AWS call. Dropping it is a person's job, with `psql` on the db-tool task. The script
accepts exactly `preview_<n>` and `preview_app`. Terraform 1.9 or newer is required.

```
terraform apply -var standing=true -var image_tag=standing-abc1234 \
  -var staging_account_id=… -var shared_account_id=…   # state key preview/app.tfstate
```

### Deploying it: `preview-app.yml` (T-1482)

`.github/workflows/preview-app.yml` runs on every push to `main` and on `workflow_dispatch`. It builds the api and worker images, tags them
`standing-<sha>` in `zuz-preview-standing/api` and `zuz-preview-standing/worker` (a rerun of a commit finds its images and skips the push), runs
`terraform init -backend-config="key=preview/app.tfstate"` and `terraform apply -var standing=true`, then waits for the api to answer `GET /v1/status` (the api serves no `/healthz`; T-1565). It **never
destroys**: there is no destroy step, so a bad deploy is undone by the next run. One run at a time (`concurrency: preview-app`, nothing
cancelled). The `preview` EAS profile (`apps/mobile/eas.json`) points at `https://preview.staging.zuzime.com`.

- **Its own role.** The job runs as `zuz-github-preview-app` (`infra/terraform/modules/oidc`), whose trust is exactly `preview-app.yml` on
  `refs/heads/main`. The ARN is composed from the repository variable `AWS_SHARED_ACCOUNT_ID`, so there is no new variable; the job also needs
  `AWS_REGION`, `AWS_WORKLOAD_REGION` and `AWS_STAGING_ACCOUNT_ID`, which `preview.yml` already uses. The role may push to the standing
  repositories (`zuz-preview-standing/<app>`) and to none of `zuz-preview/*`, read and write exactly `preview/app.tfstate` (and its lock items), use the state bucket's KMS key, assume staging's `zuz-deploy`
  and change exactly one Route 53 name, `preview.<staging domain>`.
- **State isolation.** The per-PR role (`zuz-github-ci`) now reads and writes only `preview/pr-*`, so no pull-request preview job can read or
  rewrite the standing state. Accepted risk: this isolates the state, not the resources. A pull-request job inside `zuz-deploy` can still update or
  stop the `zuz-preview-app-*` services or run the db-tool against `preview_app` (non-prod, simulated vendors, test personas, no real member data or
  money); the next `preview-app.yml` run redeploys. Any PR preview state outside `preview/pr-*` must be destroyed before `envs/shared` is applied.
- **Its own repositories (T-1534).** The standing images are `zuz-preview-standing/<app>`, pushable by `zuz-github-preview-app` alone (the
  repository policy's push Deny excepts only that role, and `zuz-github-ci` is no pusher there). The per-PR images stay in `zuz-preview/<app>`,
  pushable by `zuz-github-ci`. Why: the workflow skips a push whose `standing-<sha>` tag already exists (the repositories are immutable), and
  `infra/preview` runs whatever it finds under that tag with the `app.zuzime.com` rpId; ECR's IAM has no image-tag condition, so a pull-request
  job could otherwise push `zuz-preview/api:standing-<sha>` for a `main` commit first and have its own image run as the standing preview for
  good. `infra/preview` takes the repository from `var.standing` (`zuz-preview-standing` or `zuz-preview`), one local for both containers.
- **Image retention.** `zuz-preview` expires `pr-` images, and any other tagged image, 14 days after push, and untagged ones after 1 day (a
  `standing-` tag planted there ages out). `zuz-preview-standing` keeps the newest 5 `standing-` images by count and expires untagged ones
  after 1 day, so the running image stays pullable through a quiet fortnight.
- **Roll-out (a person, in this order).** (1) Verify the real `sub` of a `push` and of a `workflow_dispatch` job of `preview-app.yml` with the
  probe in `docs/setup/release.md` ("Verify the real subjects") and make `preview_app_subjects` match both. (2) Apply `envs/shared`, then
  `envs/staging` as an operator with `-var assume_role_name=OrganizationAccountAccessRole` (`zuz-deploy`'s trust is in a guarded set). (3) Run the
  workflow once by hand and check `https://preview.staging.zuzime.com/v1/status` (T-1565: the api serves no `/healthz`). (4) Build the `preview` profile with EAS. (5) Cost: two always-on
  Fargate tasks of 0.5 vCPU / 1 GB, about US$36 a month at us-east-1 list prices, plus small log and ECR storage; the RDS instance and ALB are
  staging's, shared.
- **T-1556.** The migration needs staging's migrate task and its two new exports (`/zuz/staging/preview/migrate_task_definition` and
  `migrate_security_group_id`): apply `envs/staging` (after any `envs/shared` change) before the preview workflows run, or the apply fails
  reading the missing parameters. Nothing changes in `envs/shared`.

### Owner step for T-1534 (after the merge; a person, never an agent)

1. Apply `infra/terraform/envs/shared` targeted at `module.ecr` and `module.oidc` (in the same session as T-1531's re-apply, if that is still
   pending). This creates `zuz-preview-standing/<app>`, takes the preview-app role off `zuz-preview/*` and puts it on the new repositories.
2. **Run `preview-app.yml` once on `main` immediately after the apply, in the same sitting** (Actions, "preview-app", Run workflow). It builds
   `standing-<sha>` into `zuz-preview-standing` and moves the standing services to it. Until it has run, `preview-app.yml` fails at its describe step (the check just before the push)
   (no repository, or no permission on the old one): it fails closed.
3. Why the same sitting: after the merge no standing image goes to `zuz-preview` any more, and the new rule there expires every tagged image 14
   days after it was *pushed* (`sinceImagePushed`). The image the standing services run today therefore expires 14 days after the last
   pre-merge standing push, which can be the day of the apply, and the next task restart (a deploy, a scale event, a host replacement) would
   fail to pull it. The run in step 2 is what moves the services onto an image that is kept.
