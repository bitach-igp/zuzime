# infra/terraform — Zuz platform (T-0003, Tab 3 §9)

Three AWS accounts under one Organization, all managed here and only here. **No console changes.**
Anything not in this tree does not exist; drift is a bug to fix in HCL, not in the console. The
one exception is the break-glass role in prod, whose every use is an incident with a post-mortem.

| Account | Root | Holds |
|---|---|---|
| club-shared (Organization management) | `envs/shared` | ECR, Route 53, GitHub OIDC CI role, Organization CloudTrail, Security Hub, vault-locked backup destination, Terraform state |
| club-staging | `envs/staging` | Full stack on vendor sandboxes; hosts PR previews (`infra/preview`) |
| club-prod | `envs/prod` | Full stack at pilot sizing; CI deploys, humans break glass |

## Layout

```
bootstrap/            state bucket + lock table + CMK (local state, run once)
envs/{shared,staging,prod}/   deployable roots: main.tf variables.tf outputs.tf versions.tf backend.hcl
modules/
  network/            VPC, 3 AZ × {public, private, database} subnets, NAT, S3/Secrets/KMS/ECR/Logs endpoints,
                      flow logs (T-1500: no Client VPN; the admin console is on the public ALB)
  rds/                Postgres 16, Multi-AZ by default (`multi_az`; staging false, T-1540), gp3, CMK, 35-day PITR, PI, forced TLS, managed master secret, read replica
  ecs-service/        Fargate service + task def + roles + CMK log group + SG + CPU autoscaling + ALB rule
  alb/                HTTPS-only ALB (TLS 1.3 and 1.2, ECDHE + AES-GCM only: ELBSecurityPolicy-TLS13-1-2-Res-2021-06, T-1541; X-Forwarded-For appended, T-1500), access logs, regional WAF (managed rules, per-IP limits, the admin host's `/auth/` limit and optional country allow-list, body-size exemptions for named routes), webhook listener with IP allow-list
  cloudfront-waf/     Private KMS S3 origin + OAC + CloudFront (TLS 1.2_2021, logging) + CLOUDFRONT WAF + security headers
                      (WAF and CloudFront on the `aws.edge` provider, us-east-1; the bucket on the stack's region, T-1307)
  kms/                CMK with rotation, alias and service/cross-account policy
  secrets/            Secrets Manager containers (values set out of band) + read policy document
  oidc/               GitHub OIDC provider and the CI role
  log-bucket/         SSE-S3 delivery bucket for ALB / CloudFront / S3 access logs (the one non-CMK bucket)
tests/                terraform test (plan mode, mocked provider): network, rds, ecs-service
```

Sizing in `envs/prod` follows the spec: api 2 × 1 vCPU/2 GB (2–8, CPU 60 %), jit same image
(2–6), worker 2 × 0.5 vCPU/1 GB (2–6), RDS db.r7g.large Multi-AZ gp3 200 GB PITR 35 d + read
replica, web apps on CloudFront. Staging is the same shape on db.t4g.large, one NAT, no replica, and a single-AZ database (`db_multi_az`, default false: no standby, T-1540).

Certificates: one ACM certificate per environment in the stack's region (ALBs) and one with the
same names in us-east-1 for CloudFront (`aws_acm_certificate.edge` on the `aws.edge` provider; `edge_region`
admits us-east-1 only, an AWS requirement for CloudFront certificates and CLOUDFRONT-scope WAF). Both validate
through the same DNS records (T-1307).

## Bootstrap order

1. **Organization management account = club-shared.** Sign in through Identity Center with an
   administrator permission set. Everything below runs from a laptop once; after that only CI
   applies.
2. `bootstrap/` with local state:
   ```
   cd bootstrap && terraform init && terraform apply -var shared_account_id=<id>
   ```
   Creates `zuzime-tfstate`, the lock table and their CMK. Keep `terraform.tfstate` from this
   root in the team password manager; it is tiny and only ever changes here.
3. `envs/shared`:
   ```
   cd envs/shared && terraform init -backend-config=backend.hcl
   terraform apply -var shared_account_id=<id> -var prod_account_id=<existing prod id> -var github_repository=<owner/repo> \
     -var github_repository_subject=<owner>@<owner id>/<repo>@<repo id>
   ```
   Creates the Organization, the staging account (root e-mail in `member_accounts`, which refuses a
   `prod` key), the SCP, ECR, the hosted zone, the CI roles, CloudTrail, Security Hub and the locked vault.
   Prod is never created here (T-1305): it is the existing account, passed as `prod_account_id` (never written into a `.tf`
   file). The order: (1) this apply, with `prod_account_joined` and `prod_pipeline_cutover` at their defaults (false);
   (2) invite prod from club-shared (`aws organizations invite-account-to-organization --target Id=<prod id>,Type=ACCOUNT`),
   after T-1306 is applied; (3) once prod accepts, a one-time `terraform import` of `aws_organizations_account.prod[0]`, then a
   saved plan, then the apply of that plan, all with `-var prod_account_joined=true -var prod_account_email=<real prod root
   e-mail>`. Run exactly the command block in `docs/setup/release.md`, step 3: it stops unless the account is in state and the
   saved plan's only action for it is `no-op` (so a typo'd e-mail can never create a second account); (4) `envs/prod-access`.
   **The SCP `zuz-guardrails` (T-1306)** is attached to the staging account, never to the Organization root: joining changes nothing
   in prod, and an account created or invited later is not bound until it gets its own attachment. It binds prod only once the owner
   sets `attach_region_scp_to_prod` (default false; it needs `prod_account_joined`), after T-1316's audit of prod's legacy systems and
   a before-and-after prod plan. T-1311's first `envs/prod-access` apply runs before that; once the SCP binds prod, only
   `OrganizationAccountAccessRole` may set the account public-access block or change itself, so every later `envs/prod-access` apply
   runs as that role (`docs/setup/release.md`, step 3). `allowed_regions` defaults to `eu-west-1`, `eu-central-1` and `us-east-1`, and
   must include `region`. **Security Hub:** the organization configuration keeps `auto_enable = true` (owner decision, 2026-12-08), so
   Security Hub is enabled in prod when it joins, with its Security Hub, AWS Config and standards costs there accepted.
   Delegate the domain to `hosted_zone_name_servers`. Put `ci_role_arn`, `prod_handoff_role_arn` and the account ids into
   the GitHub repository variables `AWS_CI_ROLE_ARN`, `AWS_PROD_HANDOFF_ROLE_ARN`, `AWS_SHARED_ACCOUNT_ID`,
   `AWS_STAGING_ACCOUNT_ID` (the full list is in `docs/setup/release.md`). `AWS_CI_ROLE_PROD_ARN` is retired (T-0078): delete it once
   T-0079 has merged. The prod pipeline's handoff also needs `AWS_PROD_PIPELINE_STARTER_ROLE_ARN` (`envs/prod-pipeline` output
   `starter_role_arn`, T-0084) and `PROD_PIPELINE_NAME` (T-0096's pipeline). Keep `prod_pipeline_cutover` false until
   `envs/prod-pipeline` with T-1302 is applied (`docs/setup/release.md`, "Prod pipeline roles").
4. `envs/staging`, then `envs/prod`. The first apply in each member account assumes `OrganizationAccountAccessRole`, because the
   `zuz-deploy` role is created by that apply. Staging's is the one Organizations created; prod joined by invitation and has none, so
   `envs/prod-access` (T-1311, `docs/setup/prod-access.md`: local state, applied once with the owner's local administrator credentials
   in prod, before this step) creates it there first:
   ```
   terraform init -backend-config=backend.hcl
   terraform apply -var assume_role_name=OrganizationAccountAccessRole \
     -var account_id=<member id> -var shared_account_id=<id> -var hosted_zone_id=<zone> \
     -var ecr_registry=<envs/shared output ecr_replica_registry: <id>.dkr.ecr.<this stack's region>.amazonaws.com> -var image_tag=<sha> \
     -var locked_backup_vault_arn=<from shared> -var pager_endpoint=<https pager integration URL>
   ```
   `ecr_registry` is the `ecr_replica_registry` output of `envs/shared` (T-1319): the release repositories replicate to `ecr_replica_region`
   (default eu-west-1) and the stack fails its plan if the registry's region is not its own `region`. The source registry (`ecr_registry`
   output) stays where `release.yml` pushes and scans. Staging also takes `preview_ecr_registry` (that source registry host, required): previews pull `zuz-preview/*`, which is not replicated.
   Later applies (and all CI applies) use the default `zuz-deploy`, which the CI roles may
   assume (prod's only the prod CI role, T-0070). Prod additionally takes `break_glass_principal_arns`.
   Prod also requires `member_app_url` (T-2187), the https origin the member app's web site is served on, in every plan and apply: it has
   no default. Its value goes in prod's tfvars, never in this repository.

   **Prod's guarded set (T-1302, T-1326, T-1387).** `zuz-deploy`, its `PowerUserAccess` attachment, its inline policies `zuz-iam-scope`,
   `zuz-prod-pipeline-guard` and `zuz-prod-legacy-fence`, the managed fence policies `zuz-prod-tag-fence`, `zuz-prod-service-fence` and
   `zuz-prod-send-fence` with their three attachments to `zuz-deploy`, `zuz-break-glass` and its `AdministratorAccess` attachment are
   applied by an operator, never by the pipeline (T-1302's `guard.sh` refuses a plan that changes them, at the guard rather than late at
   apply). IAM enforces it too: `zuz-iam-scope` denies `zuz-deploy` every
   IAM write on, `iam:PassRole` of, and `sts:AssumeRole`/`sts:TagSession` on `zuz-deploy` and `zuz-break-glass`
   (`DenyGuardedRoles`, `DenyGuardedRoleSessions`), and attaching `AdministratorAccess`, `IAMFullAccess` or `PowerUserAccess` to any
   `zuz-*` role (`DenyAdminPolicies`); it still manages the service roles otherwise. **This is not a full self-deny on its own.**
   `ManageZuzRoles` still lets `zuz-deploy` create or retrust another `zuz-*` role (a task role such as `zuz-api-task`), write an
   inline `"Action": "*"` policy on it and assume it (`PowerUserAccess` allows `sts:AssumeRole`); that role can then rewrite
   `zuz-deploy`, `zuz-break-glass` and the guard. Only T-1314's `zuz-prod-boundary` with `DenyUnboundedRoles` and `DenyIamWrites`
   closes it, so **T-1314 must be applied before the first prod pipeline deploy**, as well as this change (both by an operator).

   The guarded set also holds four managed policies (T-1314, T-1315, T-1401; in `guard.sh`'s list, and the resources `zuz-prod-boundary-guard`
   denies `zuz-deploy` any version, delete or tag change on, `boundary_policy_arns` in `envs/prod`): `zuz-prod-boundary`
   (`aws_iam_policy.deploy_boundary`), `zuz-prod-boundary-guard` (`aws_iam_policy.deploy_boundary_guard`, with its attachment to
   `zuz-deploy`, `aws_iam_role_policy_attachment.deploy_boundary_guard`) and `zuz-prod-pipeline-boundary`
   (`aws_iam_policy.pipeline_boundary`, the boundary of the four `zuz-prod-pipeline-*` roles of `envs/prod-pipeline`) and
   `zuz-prod-service-role-boundary` (`aws_iam_policy.service_role_boundary`, T-1405: `Allow *`, the IAM denies, the alarm deny and the pipeline guard; the boundary of
   `zuz-prod-backup` and the RDS monitoring role, which are in the guarded list with their attachments, and which `zuz-deploy` may not
   re-trust or re-policy). All are created and changed by an operator apply of `envs/prod`; `envs/prod-pipeline` only reads the pipeline
   boundary, so apply `envs/prod` first.

   **Prod's permission boundary (T-1314, rebuilt by T-1401: an allow-list).** `aws_iam_policy.deploy_boundary` (`zuz-prod-boundary`) has
   one `Allow` of `ecr`, `logs`, `secretsmanager`, `kms`, `ses` and `sms-voice` (`local.boundary_allow_actions`: the services the runtime
   roles use; every other service is refused), minus every IAM write, minus passing or assuming `zuz-deploy` and `zuz-break-glass`, minus
   changes to the break-glass alarm rules, minus the pipeline's data (`DenyPipelineData`, `ArtifactKey`), plus a name fence on secrets and log
   groups (`local.legacy_fence_zuz_names`, shared with zuz-deploy's legacy fence), the send fence and the Project tag on KMS keys. About 3,700 of
   6,144 characters. Every role `envs/prod` creates carries it except `zuz-prod-backup` and the RDS monitoring role, which carry
   `zuz-prod-service-role-boundary` (`Allow *` and the IAM denies; AWS Backup and Enhanced Monitoring need what the allow-list refuses);
   break-glass is exempt by name (T-1297). `zuz-deploy` also carries the managed policy `zuz-prod-boundary-guard`: every `zuz-*` role but the
   two service roles needs `zuz-prod-boundary`, those two need the service-role boundary and may not be re-trusted or re-policied, no
   boundary may be removed, and no boundary policy may change. All are created and changed by an operator apply only.

   **Prod's legacy fence (T-1312).** Prod also runs older systems (databases, Lambdas, the `bpay-terraform-state` bucket, email and SMS
   identities), and `PowerUserAccess` reaches all of them. `zuz-deploy` therefore has a third inline policy, `zuz-prod-legacy-fence`
   (`aws_iam_role_policy.deploy_legacy_fence`, applied by an operator with the rest of the guarded set): a Deny per service (S3, RDS,
   OpenSearch, Lambda, DynamoDB, Secrets Manager, SSM, CloudWatch Logs, and the manage actions of SES and SMS) on every resource not
   named the way ZuZ names its own (`zuz-*`, `zuz/*`, `/zuz/*`, the SES identity `var.domain`). No legacy resource is listed in the code.
   `docs/setup/prod-legacy.md` has the inventory, the name rule and how to see a denial; `tests/prod-legacy-fence.tftest.hcl` judges the
   rendering and broken versions of it with a test-only model (`tests/fence-evaluator`). The three inline policies share IAM's 10,240-character
   limit on the role; the test asserts they fit.

   **The guarded set (T-0089, T-0076 decision (e)).** In `envs/staging` the guarded set is `zuz-deploy-record` and its policy (the only
   role that may write staging's deploy record), `zuz-deploy` and its policies (`zuz-iam-scope`, `zuz-deploy-guard`) and the
   permissions boundary `zuz-deploy-boundary` (`aws_iam_policy.deploy_boundary`, T-0039). It is created, and every later change to it
   is made, by an operator apply with `-var assume_role_name=OrganizationAccountAccessRole`, before the next deploy; T-0090's deploy
   refuses a plan that would change it. **The T-0039 pull request itself changes the guarded set: an operator applies `envs/staging`
   after it merges and before the next staging deploy** (`zuz-deploy` has no `iam:CreatePolicy`, so a CI apply cannot create the
   boundary). Since T-0090 a staging deploy run before that apply plans the whole root first and stops at the guarded-set check
   (`check-plan.sh --refuse-guarded`, "This deploy would change the guarded set (…)"), before the migration and before it sets
   `deploy-in-progress`: nothing is migrated, rolled or marked. Recovery: the operator apply of `envs/staging`, then run the deploy
   again. The first bootstrap apply of staging is an operator apply already, so it satisfies this.
   Once applied, IAM enforces the rule (T-0039, not gated
   on the cut-over below): every role this root creates other than `zuz-deploy` and `zuz-deploy-record` carries the boundary (no IAM
   write, no record write, no pass or assume of those two); `zuz-deploy` may not create a `zuz-*` role or change its policies unless it
   carries the boundary (`DenyUnboundedRoles`, which therefore covers `zuz-deploy` and `zuz-deploy-record`), may not remove a boundary,
   and may change nothing on itself (`DenySelf`) or on the boundary policy. That `iam:CreateRole` with a boundary succeeds under these
   statements is verified by the post-apply check (T-0090's docs), not by the tests here. A preview stack created before the boundary
   existed has unbounded roles that `zuz-deploy` can no longer change or tear down: re-apply it (which sets the boundary) or destroy it
   by an operator.
   **Cut-over:** `zuz-deploy-guard` (in `envs/staging`) and the SCP statement `ProtectStagingDeployRecord` (in `envs/shared`) exist only
   when `staging_deploy_cutover` is true in each root; the same variable in `envs/shared` also takes `deploy.yml` on staging and
   `envs/staging.tfstate` away from `zuz-github-ci`. The default is true since T-0090, which moved `deploy.yml`'s staging job to
   `zuz-github-staging-deploy` and its record writes to `zuz-deploy-record`. Apply the roots in the order of `docs/setup/release.md`,
   "Roll-out of the staging deploy record" (`envs/shared`, then `envs/staging` by an operator, then the repository variable
   `AWS_STAGING_DEPLOY_ROLE_ARN`), never while a staging deploy is running. `-var staging_deploy_cutover=false` is only that roll-out's
   back-out.
   **Outside trust (T-1271).** `envs/shared` enables resource control policies and attaches `zuz-staging-external-trust` to the staging
   member account: no staging `zuz-*` role may be assumed by a principal outside the organization (AWS services excepted), nor through
   web identity or SAML federation, whatever the role's trust says, so a bounded role that a preview creates with an outside trust is
   useless. Not gated on the cut-over (the organization's own roles are never refused). `tests/shared-external-trust.tftest.hcl` asserts
   the policy's structure and judges its rendering, and broken versions of it, with a test-only model (`tests/rcp-evaluator`).

5. Set secret values. Terraform creates only the containers under `zuz/<env>/…`. Generate and load the
   key material with `node tools/secrets/index.mjs --env <env> --region <region>` and load each vendor secret
   from its dashboard; `docs/setup/secrets.md` lists every container, its source and its rotation. `tfvars` never
   hold secrets and the RDS master password is generated and rotated by RDS itself.
6. The admin console needs no VPN (T-1500, owner answer 8): it is at `https://admin.<domain>` on the public ALB,
   behind its WAF (the managed rules, the per-address limit, a tighter per-address limit on `/auth/`, and the optional
   country allow-list `admin_allowed_countries`, default empty), and staff sign in with a Zuz staff passkey. There is
   nothing to set up for it here.

Webhook ingress is switched on by setting `webhook_provider_cidrs` to the provider's published
egress ranges; it gets its own listener on 8443 whose security group admits only those ranges, plus
a WAF rule that blocks `/webhooks/*` and `/v1/webhooks/*` from anything else, on every listener (T-1934). The API serves a
webhook only under those two spellings, as sent. `/hooks/{provider}` is not under this rule: each of those providers has its own verifier.

## How CI deploys

`aws-actions/configure-aws-credentials` assumes a CI role in club-shared via GitHub OIDC: `zuz-github-ci`
for named workflows on `main`, staging and pull requests (T-0074). No GitHub job reaches prod: `zuz-github-ci-prod` trusts no GitHub
subject (T-0074) and, after T-0078's cut-over, only the AWS prod pipeline's deploy build; GitHub's `release.yml` can only start that
pipeline, through `zuz-github-prod-handoff` and the pipeline's starter role (T-0078). Terraform's
providers then assume `zuz-deploy` in the target account; the backend and Route 53 use the CI
role directly. No access key exists anywhere.

## Security gates

- `tfsec --force-all-dirs infra/terraform` runs in `ci.yml` (T-1201) and scans every directory with a `.tf` file under `modules/`, `envs/` and `bootstrap/` (the log shows the files-read count; one file means the scan has regressed). The tree is clean; every `#tfsec:ignore` carries a
  one-line reason next to it (public ALB 443, log stream wildcards, SSE-S3 log delivery buckets,
  `ecr:GetAuthorizationToken`, state object prefix).
- Encryption at rest with CMKs everywhere (RDS, Secrets, S3, CloudWatch, ECR, backups, state);
  Performance Insights, CloudTrail and DynamoDB included. S3 block-public-access is set at account
  level in every account.
- IAM: task roles start empty; the deploy role is PowerUser plus IAM scoped to `zuz-*` roles.
- Logging: VPC flow logs, ALB access logs, WAF logs, CloudFront logs, RDS Postgres logs, Route 53
  query logs, Organization CloudTrail with log-file validation and CloudWatch delivery.

## DR

RDS PITR 35 days. AWS Backup takes a daily snapshot at 03:00 UTC, keeps it 35 days and copies it
to `dr_region` (eu-central-1 by default; the workload `region` defaults to eu-west-1, and a plan with the two equal is refused, T-1308)
and to the vault-locked `zuz-locked` vault in club-shared (compliance lock,
min 35 / max 400 days; `changeable_for_days = 3` cooling-off, after which the lock is immutable).
`zuz-locked` and its key are in `locked_vault_region` (default `eu-central-1`, must be in `allowed_regions`; club-shared's other
resources stay in `region`), so prod's copy from `eu-west-1` is one cross-Region, cross-account action. `envs/shared` turns on
cross-account backup in the management account (`aws_backup_global_settings`); without it no cross-account copy runs.

The copy decrypts with prod's source key (T-1331): AWS Backup requires a customer managed source key to be shared with the destination
account, and RDS recovery points keep the DB's key, `module.kms_rds`. Its policy carries the `kms` module's `CrossAccountBackupCopy`
statement for club-shared's root (`shared_account_id`) and no other account; `envs/prod` refuses `shared_account_id == account_id`.
No other prod key is shared. First-run check after the first copy job: it completes in `zuz-locked` (eu-central-1). A failure with
`kms:CreateGrant` or `kms:Decrypt` AccessDenied means look at `module.kms_rds`'s key policy in prod first (the source key), then at
`module.kms_backup` in `envs/shared` (the destination vault's key).

### Narrowing the backup keys (T-1343)

The broad `CrossAccountBackupCopy` statement of T-1331 stays the default. Two toggles, both `false`, narrow it: `kms_backup_cross_account_narrow`
in `envs/shared` (the destination key, `module.kms_backup`) and `kms_cross_account_narrow` in `envs/prod` (the source key, `module.kms_rds`).
Narrowed, `kms:CreateGrant` is allowed only with `Bool kms:GrantIsForAWSResource = true` (statement `CrossAccountBackupGrant`), and the decrypt
family (`kms:Decrypt`, `kms:DescribeKey`, `kms:ReEncrypt*`, `kms:GenerateDataKey*`) only under `StringEquals kms:ViaService`, whose values are
`backup` and `rds` endpoints (`<service>.<region>.amazonaws.com`) in the key's own region and in the copy destination's region
(`locked_vault_region`). The AWS KMS condition-keys page gives the value form but not which region's endpoint calls during a cross-Region,
cross-account copy, so both are listed; the owner confirms the values from the CloudTrail events (`kms:ViaService`, `invokedBy`) of a
completed copy job before turning a toggle on.

Rollout (operator, after merge; each step is one variable in one root's apply):

- Prerequisite: T-1331 applied, and one copy job of a prod RDS recovery point into `zuz-locked` has reached `COMPLETED` with the broad
  statements. Until then both toggles stay `false`.
- Alarm: a failed copy job pages through the existing `<env>-backup-copy-failed` EventBridge rule in `modules/alarms` (`Copy Job State Change`,
  state `FAILED`, to the pages topic, RUN-08), in the source account and region of each copy. Confirm it is applied in prod (and staging, if
  used below) before step 1; this card adds no alarm.
- Step 1, non-prod path first: set `kms_backup_cross_account_narrow = true` in `envs/shared` and apply. This narrows only the destination
  key. Drive it with an on-demand copy job (`aws backup start-copy-job`) from staging into `zuz-locked` if a staging copy has already
  completed there with the broad statement; otherwise with an on-demand prod copy job, run straight after the apply and before the next
  03:00 UTC scheduled run. It must reach `COMPLETED`.
- Step 2: set `kms_cross_account_narrow = true` in `envs/prod`, apply, run an on-demand prod copy job into `zuz-locked`; it must reach
  `COMPLETED`. Then watch the next scheduled copy.
- Rollback, at any step (a `FAILED` copy, a `backup-copy-failed` page, or CloudTrail `AccessDenied` on `kms:DescribeKey`, `kms:Decrypt`, `kms:ReEncrypt*`,
  `kms:GenerateDataKey*` or `kms:CreateGrant`): set the variable back to `false` in that root and apply; this restores T-1331's broad
  statement. Re-run the copy job, and record the `viaService` value CloudTrail shows so the local can be corrected in a follow-up card.

## Markets

Phase 1 launches only IL; US stays dormant. Each env root (`envs/prod`, `envs/staging`) takes
`var.markets`, a set of lower-case codes defaulting to `["il"]`. It must contain `il` and may name
only `il` and `us` (anything else fails the plan on the variable). One api, jit and worker service,
three hosts, a webhook rule, a database ingress rule and the per-market alarms exist for each market
in the set. Listener rule priorities keep each market's fixed offset, so adding `us` later moves
nothing. `ADMIN_API_URL_US` (T-1180) is set on the admin app only when `us` is in the set; without it the
admin app has no US market and refuses a US request (it never falls back to the IL API).

`api.<domain>` (T-1174) is the public API host of the apps and the member token issuer. For phase 1 it is an A record to the public ALB
(`aws_route53_record.api_public`; the `*.<domain>` certificate already covers it) and only IL's api listener rule matches it, beside
`api-il.<domain>` (`output.api_host_headers`). Adding US does not move it. The record appears on the next apply of each env root. The WAF
large-body exemption for roster imports still names `api-il.<domain>` only.

To bring US back, set `markets = ["il", "us"]` in the environment's tfvars and plan: the US services,
records, rules and alarms are created and no IL resource changes (the alarms dashboard widget is edited in place, because its
`webhook.lag_s` metric list is built from the markets).

Warning: an environment that was already applied with US services (the earlier default built both)
will show those destroyed on its next plan: the api, jit and worker services with their task definitions, target groups, task
roles, security groups, autoscaling and CloudWatch log groups (the US log history is lost), the webhook listener rule, the
database ingress rules, the DNS records and the US alarms. Review that plan before applying, or set `markets = ["il", "us"]` in tfvars to keep them.

## Tests

```
cd infra/terraform
terraform init -backend=false
terraform test            # plan-mode assertions with mock_provider "aws"; no credentials
terraform fmt -check -recursive
for d in bootstrap envs/*; do (cd $d && terraform init -backend=false && terraform validate); done
```

`tests/network.tftest.hcl` checks the 3 × 3 subnet layout, that no subnet auto-assigns public
IPs, that the database tier has no default route, the endpoint set and flow logs.
`tests/rds.tftest.hcl` checks `storage_encrypted`, `multi_az`, `backup_retention_period = 35`,
`publicly_accessible = false`, pilot sizing, managed master password and SG-only ingress.
`tests/staging-rds.tftest.hcl` checks that the staging root's database is single-AZ by default and Multi-AZ only when `db_multi_az` is set, and that the prod root passes no `multi_az` (so the module's Multi-AZ default stands).
`tests/ecs-service.tftest.hcl` checks private networking, Secrets-Manager-only secrets and scaling.
