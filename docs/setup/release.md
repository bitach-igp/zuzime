# Releasing images to ECR

`.github/workflows/release.yml` (T-0030) builds the `api`, `worker`, `admin`, `console` and `migrate` images (the last prepares the database, `docs/setup/database.md`) for one commit that
is already on `main`. It pushes them to club-shared's ECR as `sha-<first 12 characters of the commit>`.

- **When it runs (T-0095).** On every push to `main`, so every merge, except a push that changes only docs: `specs/**`, `docs/**`,
  `handoff/**`, `review/**` and `*.md` files anywhere. It can still be started by hand for any commit already on `main` (below).
  Runs are grouped per commit (`release-<sha>` on push, `release-<ref input>` when dispatched) and never cancelled, so each merge gets
  its own release. Each image job is also grouped by the resolved commit and image (`release-<full sha>-<app>`), so two runs for the
  same commit (a push run and a dispatch of `main`, say) wait for each other instead of racing to push the same tag.
- **Cost.** Every non-docs merge now builds and pushes five images: ECR storage for each tag (immutable, kept), an Amazon Inspector
  scan of each image, and the Actions minutes of the build. A docs-only merge costs nothing.
- **The tag the API runs.** Staging and prod pass `IMAGE_TAG = var.image_tag` to the api and jit containers, and `GET /v1/status` answers
  it in the `x-zuz-version` header, so the deploy smoke check `api-tag` can prove the new image is the one serving.
That tag is what staging and prod deploy: their roots run `${ecr_registry}/zuz/{api,worker,admin,console}:${image_tag}`; the database task runs `zuz/migrate:${image_tag}`.

**Replica (T-1319).** The release repositories (`zuz/*`; not `zuz-preview/*`) replicate from club-shared's registry to `ecr_replica_region` (default eu-west-1), where staging and prod run: `envs/shared` creates the replica repositories first (same push and admin Deny, pull and describe grants, immutability, a key in that region) and then the registry's replication rule. Replication writes as `AWSServiceRoleForECRReplication`, which the replica's push Deny excepts for `ecr:ReplicateImage` alone. Staging's and prod's `ecr_registry`, and the repository variable the workflows use for the staging registry, are the `ecr_replica_registry` output of `envs/shared`; their roots refuse a registry outside their own region. Images keep their digests, so the release record stays valid; only the host changes. A deploy must wait until every digest exists in the replica (`aws ecr describe-images --region <replica>`): T-1309 added that step to `deploy.yml`'s `verify` job ("Wait for every digest to reach the replica": every digest of the release record is looked up in `AWS_WORKLOAD_REGION` against club-shared's registry id; 40 checks 15 seconds apart, then the job fails naming each missing digest and nothing rolls; any error other than "not found" fails at once), and T-1310 adds it to the prod pipeline.

**Previews are not replicated.** Staging's `preview_ecr_registry` (a required variable, no default) is club-shared's source registry (the `ecr_registry` output of `envs/shared`, in club-shared's region); it is what `/zuz/staging/preview/ecr_registry` exports to the preview stacks, which pull `zuz-preview/*`. Put it in staging's `TERRAFORM_VARS` next to `ecr_registry` (the replica), **and in the repository variable `TERRAFORM_VARS_STAGING`** ("Terraform plan on pull requests" below): in both, add `preview_ecr_registry` and change `ecr_registry` to the replica host, or every staging plan (deploys, and the plan on infra pull requests) fails on the missing variable or the region precondition.

**Before the first eu-west-1 deploy.** ECR replication copies only images pushed after the rule exists: release images that predate it must be re-pushed or copied once (digests are kept) before staging or prod deploys from the replica. Check on first apply: the replication role's path (`aws iam get-role --role-name AWSServiceRoleForECRReplication`, after the first replication creates it) and the effect of the `aws:PrincipalArn` exception on the replica's push Deny (push a test image to `zuz/*`, then `aws ecr describe-images --region <replica>` for its digest).

- **Credentials.** The workflow gets them from GitHub OIDC, so no access key exists anywhere. It runs as the release role,
  `zuz-github-release` (`AWS_RELEASE_ROLE_ARN`, T-0086), the only role that may push to the release repositories `zuz/*`; a
  pull-request job cannot get it ("Release images: only the release role pushes" below).
- **Reruns (T-0087).** The repositories are `IMMUTABLE`, so a tag can be pushed once. When the tag is already there, the run reads the
  `org.opencontainers.image.revision` label of the image it points to (by digest): this run's commit means a rerun of the same commit,
  and the push is skipped; another commit, or no label, fails the run with an error naming the repository, the tag, the label found and
  the commit expected, and nothing is built. A rerun also fails if the release record (below) already names another digest for that
  image. See "The release record" below.
- **Scan gate, SBOM and base images (T-0049).** After each push (and on a rerun that skipped the push) the job
  generates a CycloneDX SBOM with Syft, uploads it as the run artifact `sbom-<app>` and attaches it to the ECR image as an OCI
  referrer (`application/vnd.cyclonedx+json`, `oras attach`). It then waits up to 20 minutes for the Amazon Inspector enhanced scan
  (`envs/shared`: `aws_inspector2_enabler` and `aws_ecr_registry_scanning_configuration`, scan on push for `zuz/*`) and
  fails on any CRITICAL finding (active or suppressed) that has a full or partial fix, unless the exception list below excuses it. The images are built
  `FROM node:22.24.0-bookworm-slim@sha256:<index digest>`; a test (`tools/release/release.test.mjs`) fails if the Dockerfiles disagree.
  A run that fails the gate leaves its image in ECR (the tags are immutable) but prints no deploy line: do not deploy that tag.
- **Deploying.** Not part of this workflow: `deploy.yml` (T-0050, `docs/setup/deploy.md`) takes the tag this one prints, migrates the database, rolls the services, runs the smoke suite and records the tag. Staging on demand; prod only after staging has run the tag for an hour and the GitHub environment's reviewers approve. Since T-0090 the staging job runs as `zuz-github-staging-deploy` and writes the deploy record through `zuz-deploy-record`, and `staging_deploy_cutover` defaults to true in `envs/staging` and `envs/shared`; apply them only in the order of "Roll-out of the staging deploy record" below.

The workflow does nothing useful until a person with AWS administrator access has done the one-time steps
below, in this order.

## One-time setup

### 1. Sign in to club-shared as an administrator

You need:
- club-shared, the Organization management account;
- an Identity Center administrator permission set;
- Terraform 1.9.8 and AWS CLI v2.

Sign in, then check the account id. `<shared id>` below is this 12-digit value:

```sh
aws sso login --profile club-shared-admin
export AWS_PROFILE=club-shared-admin
aws sts get-caller-identity --query Account --output text
```

### 2. Apply `infra/terraform/bootstrap`

This step uses local state, runs once and creates the Terraform state bucket, the lock table and their key:

```sh
cd infra/terraform/bootstrap
terraform init
terraform apply -var shared_account_id=<shared id>
```

Keep this root's `terraform.tfstate` in the team password manager (`infra/terraform/README.md`, step 2).

### 3. Apply `infra/terraform/envs/shared`

This step creates:
- the Organization, the staging account and the SCP. Prod is **not** created (T-1305): it is the existing account, which also runs
  legacy systems, passed as `prod_account_id` and adopted once it has joined the Organization (the order below);
- ECR (`modules/ecr-repositories`, T-0075, T-0086): the release repositories `zuz/api`, `zuz/worker`, `zuz/admin`, `zuz/console` and
  `zuz/migrate`, pushable only by `zuz-github-release` and never expired, and the preview repositories `zuz-preview/api`,
  `zuz-preview/worker` and `zuz-preview/admin`, pushable only by `zuz-github-ci` and expired 14 days after push; all `IMMUTABLE`;
- the hosted zone;
- the GitHub CI roles (`zuz-github-ci`, `zuz-github-release`, `zuz-github-staging-deploy`, `zuz-github-plan`, `zuz-github-prod-handoff`)
  and `zuz-github-ci-prod`, which is not a GitHub role any more (T-0078: "Prod pipeline roles" below);
- CloudTrail, Security Hub and the locked backup vault.

**Apply it as an identity NOT named `zuz-*`** (an Identity Center administrator session, as in step 1, or a future apply role with
another name). Every repository's policy denies `role/zuz-*` in club-shared the repository-admin actions (policy, lifecycle, tag
mutability, deletion), so that no CI role can weaken the push Deny or the retention; an identity under that pattern would lock itself
out of the repositories it manages, and only the account root could repair them. The plan fails if the caller's role matches the
pattern (`modules/ecr-repositories`).

The defaults for the domain and staging's root e-mail are placeholders on `zuz.example`, and
the apply refuses them (T-0057): pass your real domain and an address you control. AWS sends the new staging account's
root sign-in to that address. The domain, its delegation and the mail records are in `docs/setup/domain.md`.
`prod_account_id` has no default and is never written into a `.tf` file: pass it with `-var` (or a tfvars file kept outside the
repository). `member_accounts` refuses a `prod` key.

The owner's order (T-1305):

1. **First apply, before prod is invited** (`prod_account_joined` at its default, false; `prod_pipeline_cutover` at T-0078's default,
   false, which is safe before the prod pipeline exists). It creates staging and nothing that needs prod to exist or to have joined:

   ```sh
   cd infra/terraform/envs/shared
   terraform init -backend-config=backend.hcl
   terraform apply \
     -var shared_account_id=<shared id> \
     -var prod_account_id=<existing prod id> \
     -var github_repository=bitach-igp/zuzime \
     -var github_repository_subject=bitach-igp@343408109/zuzime@1421863659 \
     -var root_domain=<your domain> \
     -var dmarc_report_address=<mailbox that receives DMARC reports> \
     -var 'member_accounts={staging={name="club-staging",email="<staging root e-mail>"}}'
   ```

2. **Invite prod**, from club-shared: `aws organizations invite-account-to-organization --target Id=<existing prod id>,Type=ACCOUNT`.
   T-1306 must be merged and its `envs/shared` apply (step 1, which T-1305 and T-1306 share) done first: since T-1306 the guardrail
   SCP is attached to the staging account, not the Organization root, so joining binds nothing in the legacy account.
3. **Accept the handshake in prod, then adopt the account with a one-time import** (not an `import` block: Terraform 1.9.8 allows
   those only in a root module, and the `envs/shared` tests load this root as a module). Use the same `-var` flags for all three
   commands, `prod_account_email` being the legacy account's **real** root e-mail:

   ```sh
   cd infra/terraform/envs/shared
   VARS=(
     -var shared_account_id=<shared id>
     -var prod_account_id=<existing prod id>
     -var prod_account_joined=true
     -var prod_account_email=<existing prod root e-mail>
     -var github_repository=bitach-igp/zuzime
     -var github_repository_subject=bitach-igp@343408109/zuzime@1421863659
     -var root_domain=<your domain>
     -var dmarc_report_address=<mailbox that receives DMARC reports>
     -var 'member_accounts={staging={name="club-staging",email="<staging root e-mail>"}}'
   )
   (
     terraform import "${VARS[@]}" 'aws_organizations_account.prod[0]' <existing prod id>
     terraform state show 'aws_organizations_account.prod[0]' >/dev/null || { echo "prod not in state: stop"; exit 1; }
     terraform plan -out prod-joined.tfplan "${VARS[@]}"
     terraform show -json prod-joined.tfplan | jq -e '[.resource_changes[] | select(.address=="aws_organizations_account.prod[0]") | .change.actions] == [["no-op"]]' || { echo "plan would create or change the prod account: stop"; exit 1; }
     terraform apply prod-joined.tfplan
   )
   ```

   The two checks are mechanical, so nothing depends on reading a long plan: the apply runs only if the account is in state after
   the import and the saved plan's only entry for `aws_organizations_account.prod[0]` is `no-op`. The `jq` expression also fails
   when the plan has no entry for the account at all, and on any create, update or replace. The parentheses run the block in a
   subshell, so a failed check's `exit 1` ends the block without closing your shell. Apply only that saved plan, never a fresh
   `terraform apply`. If a check stops the block, do not apply: re-run the import, or read the plan to see what it would change
   (any `update` to the account means an ignored attribute is missing from `ignore_changes`: fix that by pull request). The
   backstop if a create were applied anyway: AWS Organizations refuses to create an
   account with an e-mail that another AWS account already has (`CreateAccount` fails with `EMAIL_ALREADY_EXISTS`), which is why
   `prod_account_email` must be the legacy account's real root e-mail and never a new address. The account is kept with
   `prevent_destroy` and ignores `name`, `email`, `role_name`, `iam_user_access_to_billing` and tags, so a later plan never renames,
   retags, replaces or removes it. To stop managing it, use a `removed` block with `destroy = false`, never a plain deletion.
4. `envs/prod-access` (T-1311). Its **first** apply, with the owner's local administrator credentials in prod, creates
   `OrganizationAccountAccessRole` there, and must run while `attach_region_scp_to_prod` is still false.
5. Only after T-1316's audit and a before-and-after prod plan: `-var attach_region_scp_to_prod=true` (with `prod_account_joined=true`)
   attaches `zuz-guardrails` to prod.
   The audit is `tools/release/prod/legacy-account-audit.sh --allowed-regions <the SCP's list>`, run with read-only credentials in prod,
   and the procedure (saved plans of `envs/prod` and `envs/shared` before; the flip plan with exactly one new attachment; apply; the audit and legacy smoke checks again; a plan of `envs/prod` after, compared with the one before, and the SCP detached if they differ; the back-out) is
   `docs/setup/prod-legacy.md`, Part 4. It sits before the first `envs/prod` apply and before this step. The S3 account public-access
   block of `envs/prod` follows the same procedure behind `manage_account_public_access_block` (default false: the first `envs/prod`
   apply creates no account-level control); setting it is an operator apply of `envs/prod` as `OrganizationAccountAccessRole`, whether
   the SCP is on or not. Pause the prod pipeline's deploy-stage transition first and re-enable it only once the pipeline-vars check passes. The same sitting must add `manage_account_public_access_block = true` to prod's `/zuz/prod/pipeline/terraform-vars` (the
   pipeline plans from it, and would otherwise plan to destroy the block), and an existing block is imported, never recreated (Part 4).

**Prod's external-trust RCP (T-1301).** `envs/shared` builds `zuz-prod-external-trust`, T-1271's and T-1298's resource control policy on prod's
`role/zuz-*` (outside-organization deny with services exempt, the `aws:SourceOrgID` confused-deputy statement, web identity and SAML denied
outright; about 1,200 of the 5,120 characters AWS allows, and prod's RCP count is 2 of the 5 AWS allows per account with `RCPFullAWSAccess`).
It is created always (unattached it binds nothing) and attached only when `attach_rcp_to_prod` is true (default false, needs
`prod_account_joined`), after T-1316's audit; it is independent of `attach_region_scp_to_prod`. Step 0, every prod `zuz-*` role on main and who assumes it
(`tests/shared-external-trust.tftest.hcl` reads the code and fails when a service principal or a federated trust appears that is not here):

| Role (stack) | Assumed by |
| --- | --- |
| `zuz-deploy` (`envs/prod`) | club-shared's `zuz-github-ci-prod` (the prod pipeline's deploy build reaches it through that role) |
| `zuz-break-glass` (`envs/prod`, only with `break_glass_principal_arns`) | club-shared Identity Center `AWSReservedSSO_*` sessions named `break-glass-*` |
| `zuz-prod-backup` (`envs/prod`) | `backup.amazonaws.com` |
| `zuz-prod-rds-monitoring` (`modules/rds`) | `monitoring.rds.amazonaws.com` |
| `zuz-prod-vpc-flow-logs` (`modules/network`) | `vpc-flow-logs.amazonaws.com` |
| `zuz-prod-<service>-execution` and `-task` for the api, jit, worker, admin and console services, `zuz-prod-migrate-execution` | `ecs-tasks.amazonaws.com` |
| `zuz-prod-pipeline` (`envs/prod-pipeline`) | `codepipeline.amazonaws.com` (trust pins its pipeline and the prod account) |
| `zuz-prod-pipeline-verify`, `zuz-prod-pipeline-deploy` | `codebuild.amazonaws.com` (trust pins the project and the prod account) |
| `zuz-prod-pipeline-start` | club-shared's `zuz-github-prod-handoff` |

No role is assumed from an account outside the organization or by web identity or SAML, and no role in `zuz-locked`'s account assumes one:
`zuz-locked` is in club-shared, and the copy into it runs as `zuz-prod-backup` through the Backup service. So the exceptions are the six service
principals and nothing else, and no role is exempt by name; `zuz-break-glass` matches `zuz-*` and is reachable from inside the organization
only (probes in the test). `OrganizationAccountAccessRole` (`envs/prod-access`) and the legacy systems' roles are not `zuz-*` and are never
named. **Not verifiable from the repository, so the owner checks it before the gate:** (1) no legacy role in prod is named `zuz-*`
(`aws iam list-roles --query "Roles[?starts_with(RoleName, 'zuz-')].RoleName"` in prod lists only roles of the table), and (2) each live
role's trust matches the table (`aws iam get-role --role-name <name>`).

**What the service statement does, exactly.** `DenyServiceAssumeRoleFromOutsideOrganization` denies when the caller is an AWS service
(`aws:PrincipalIsAWSService` true), the request carries `aws:SourceAccount` (`Null` false) and `aws:SourceOrgID` is **not** the organization's
(`StringNotEqualsIfExists`, which is true when the key is absent). So: a service call with no `aws:SourceAccount` passes (key-less
calls are exempt); one with `aws:SourceAccount` and the organization's `aws:SourceOrgID` passes; one with `aws:SourceAccount` and **no**
`aws:SourceOrgID` is **denied**, even from prod's own account; one with a foreign `aws:SourceOrgID` is denied. The statement is AWS's own
confused-deputy sample and relies on AWS populating `aws:SourceOrgID` whenever it sends `aws:SourceAccount` for a call from an organization
member (prod, once joined). It is not fail-open, and that reliance is not proven here: the test model only shows both verdicts above, so the
evidence below is what settles it before the gate flips.

**The PR is applied with the gate off first.** Merging this card and applying `envs/shared` with `attach_rcp_to_prod=false` (the default)
creates `zuz-prod-external-trust` unattached and binds nothing. Only then does the flip plan below show exactly one change, the new
attachment, so the `jq` check of `docs/setup/prod-legacy.md` ("exactly one change") holds.

**Evidence before the gate flips (staging already carries the same statements, T-1271 and T-1298).** The staging loop below proves something
only if staging's RCP, **including `DenyServiceAssumeRoleFromOutsideOrganization` (T-1298)**, was attached for the whole window it reads. T-1298
may be built but not applied, in which case the loop prints `OK` for nothing. So first, from club-shared (the management account; the
Organizations API and its CloudTrail events are global, in us-east-1), prove it:

1. The policy is attached to staging (its name on main is `zuz-staging-external-trust`):
   `aws organizations list-policies-for-target --target-id <staging account id> --filter RESOURCE_CONTROL_POLICY --query 'Policies[].[Id,Name]' --output text`
   must list `zuz-staging-external-trust`; note its id, `<policy id>`.
2. The attached content has the statement:
   `aws organizations describe-policy --policy-id <policy id> --query 'Policy.Content' --output text | jq -e '[.Statement[].Sid] | index("DenyServiceAssumeRoleFromOutsideOrganization") != null'`
   must print `true`.
3. The window starts no earlier than the later of the policy's `AttachPolicy` event on staging and its last `UpdatePolicy` event, and no
   `DetachPolicy` of it on staging came after:

```sh
ev() {  # $1 event name; prints the eventTime of every event about <policy id> (and, for attach and detach, staging), newest first
  aws cloudtrail lookup-events --region us-east-1 --lookup-attributes AttributeKey=EventName,AttributeValue="$1" --max-items 1000 \
    --query 'Events[].CloudTrailEvent' --output json |
    jq -r --arg p "<policy id>" --arg t "<staging account id>" '.[] | fromjson
      | select(.eventSource == "organizations.amazonaws.com" and .errorCode == null and .requestParameters.policyId == $p
               and ((.requestParameters.targetId // $t) == $t)) | .eventTime' | sort -r
}
ev AttachPolicy; ev UpdatePolicy; ev DetachPolicy
SINCE=<the later of the newest AttachPolicy time and the newest UpdatePolicy time, if any>   # e.g. 2026-12-01T09:30:00Z
```

   `AttachPolicy` must print at least one time, and the newest `DetachPolicy` time (if any) must be older than the newest `AttachPolicy`.
   CloudTrail's `lookup-events` reads 90 days only: if the attach is older, take the time from the organization trail's bucket instead.
4. **A run without this proof is a STOP: do not flip the prod gate.** (Policy not attached, statement missing from the content, no
   `AttachPolicy` event found, or an event time that cannot be established.)

Then, in the staging account (an operator role, read-only is enough), in staging's region, show that service `AssumeRole` calls succeed
with no AccessDenied, one role at a time, from `SINCE` on. Looking events up by each role's name (not one `AssumeRole` sweep) keeps
ECS events from crowding Backup and monitoring out of the result. If a role has no event since `SINCE`, trigger it first (force a new ECS
deployment of a staging service; an on-demand Backup job; wait for flow-log and monitoring delivery). The role's `ResourceName` in
CloudTrail is its ARN; if a lookup by ARN returns nothing for a role you know was assumed, try the bare role name, and if both are empty
treat it as no evidence (a STOP), never as a pass.

```sh
for pair in ecs-tasks:zuz-staging-api-<key>-task ecs-tasks:zuz-staging-api-<key>-execution backup:zuz-staging-backup \
            vpc-flow-logs:zuz-staging-vpc-flow-logs monitoring.rds:zuz-staging-rds-monitoring; do
  svc=${pair%%:*}; role=${pair#*:}
  echo "== $svc.amazonaws.com -> $role"
  aws cloudtrail lookup-events --region <staging region> --start-time "$SINCE" \
    --lookup-attributes AttributeKey=ResourceName,AttributeValue="arn:aws:iam::<staging account id>:role/$role" --max-items 500 \
    --query 'Events[].CloudTrailEvent' --output json |
    jq -r --arg s "$svc.amazonaws.com" '.[] | fromjson | select(.eventName == "AssumeRole" and .userIdentity.type == "AWSService" and .userIdentity.invokedBy == $s)
      | (.errorCode // "OK")' | sort | uniq -c
done
```

Each role must print `OK` with a count above zero and no `AccessDenied` line. A line other than `OK` is a stop. `codebuild` and
`codepipeline` have no counterpart in staging (it has no pipeline; `envs/staging` only reads CodeBuild), so staging cannot show them:
prod's post-attach probe (c) below covers them (start a pipeline run, then the same lookup in prod for `codebuild.amazonaws.com` and
`codepipeline.amazonaws.com`), with the back-out ready before the run starts. Do not flip the gate if any staging row shows AccessDenied.

Order, with prod joined, T-1316's audit clean and the evidence above in hand (details and back-out in `docs/setup/prod-legacy.md`, Part 4):
plan `envs/prod` and `envs/shared` before; `terraform plan ... -var attach_rcp_to_prod=true -var prod_account_joined=true` must show exactly
one new `aws_organizations_policy_attachment`; apply; run the probes below; plan `envs/prod` after and compare. Post-apply probes: (a)
`aws organizations list-policies-for-target --target-id <prod id> --filter RESOURCE_CONTROL_POLICY` lists `zuz-prod-external-trust` and
`RCPFullAWSAccess`; (b) from an account outside the organization, `aws sts assume-role --role-arn arn:aws:iam::<prod id>:role/zuz-deploy
--role-session-name probe` gets AccessDenied "explicit deny in a resource control policy" (the trust already refuses it; the message
tells the RCP is the layer); (c) wait a few minutes, then force a new ECS deployment of an api service (execution and task roles), run an
on-demand Backup job (`zuz-prod-backup`), check RDS Enhanced Monitoring and VPC flow logs keep arriving, and start a pipeline run
(`zuz-prod-pipeline`, `-verify`, `-deploy`, `-start`); the loop above (prod's role names, no `SINCE` proof needed: the attach is the apply just made), run in prod for all six services, shows `OK` and no AccessDenied;
(d) a club-shared Identity Center session still assumes `zuz-break-glass` (the rehearsal of `docs/setup/prod-pipeline.md`). Open, as for
staging: whether a service's `sts:AssumeRole` carries `aws:SourceAccount` and `aws:SourceOrgID` and whether an RCP governs it at all; the
evidence and (c) settle it. **Back-out:**
`attach_rcp_to_prod=false` and apply `envs/shared` from club-shared, or `aws organizations detach-policy --policy-id <id> --target-id <prod id>` as a
stopgap (the next apply re-attaches it unless the variable is false). The back-out needs club-shared, not a prod role the RCP could affect.

**Apply order (T-1306):** `envs/staging` and `envs/prod` still default `dr_region` to a region outside `allowed_regions`, which this SCP denies: apply `envs/shared` now, but do NOT apply `envs/staging` (or `envs/prod`) until T-1308 has moved `dr_region` to eu-central-1.

**Before the FIRST `envs/prod` apply that creates `web_apex` (T-1383).** If the interim Coming soon page is on, turn it off first: in `envs/shared` run `terraform output interim_site_enabled`; it must print `false`. If it prints `true`, remove `interim_site_enabled = true` from the tfvars, apply `envs/shared` (the distribution, the certificate and the apex and `www` records go), and wait until the distribution is deleted. Prod's web distribution takes the same apex alias, CloudFront refuses an alias another distribution holds (in any account), and Route 53 refuses a second record at a name that exists. The steps are in `docs/setup/domain.md`, "Interim Coming Soon page". `www.zuzime.com` has no record after that until a card adds one.

**Who may change the account public-access block and `OrganizationAccountAccessRole` (T-1306).** In every account the SCP binds,
`s3:PutAccountPublicAccessBlock` is denied to every principal but `OrganizationAccountAccessRole` (`ProtectAccountPublicAccessBlock`),
the operator role that applies `envs/staging` and `envs/prod`; `zuz-deploy`'s CI applies only read the block. And only that role may
create, re-trust, re-policy, tag or delete itself (`ProtectOrganizationAccessRole`), so no other administrator (a legacy IAM admin in
prod, an Identity Center admin in staging) can rewrite its trust, assume it and pass the first deny. Once the SCP binds prod, every
re-apply of `envs/prod-access` runs **as `OrganizationAccountAccessRole` itself** (assumed from club-shared); with any other identity
it fails. Changing either rule is a reviewed pull request applied from club-shared, which no SCP binds.

The repository was renamed from `bitach-igp/kesher-club` to `bitach-igp/zuzime` (T-1181). `github_repository` has no
default, and the CI role trusts `repo:<github_repository>:...` subjects, so an environment applied under the old name
keeps trusting the old name until `envs/shared` is applied again with `-var github_repository=bitach-igp/zuzime` and the repository's
immutable claim, `-var github_repository_subject=bitach-igp@343408109/zuzime@1421863659` ("Immutable claims" below). Until
then the workflows' OIDC role assumption fails under the new name.

### 4. Set the repository variables

These are repository variables, not secrets: none of them is a credential. Set them with the GitHub CLI
from `envs/shared`, or under Settings → Secrets and variables → Actions → Variables:

```sh
gh variable set AWS_CI_ROLE_ARN        --repo bitach-igp/zuzime --body "$(terraform output -raw ci_role_arn)"
gh variable set AWS_RELEASE_ROLE_ARN   --repo bitach-igp/zuzime --body "$(terraform output -raw release_role_arn)"
gh variable set AWS_STAGING_DEPLOY_ROLE_ARN --repo bitach-igp/zuzime --body "$(terraform output -raw staging_deploy_role_arn)"
gh variable set AWS_PROD_HANDOFF_ROLE_ARN --repo bitach-igp/zuzime --body "$(terraform output -raw prod_handoff_role_arn)"
gh variable set AWS_SHARED_ACCOUNT_ID  --repo bitach-igp/zuzime --body "<shared id>"
gh variable set AWS_STAGING_ACCOUNT_ID --repo bitach-igp/zuzime --body "$(terraform output -json member_account_ids | jq -r .staging)"
gh variable set AWS_PROD_ACCOUNT_ID    --repo bitach-igp/zuzime --body "$(terraform output -json member_account_ids | jq -r .prod)"
gh variable set AWS_REGION             --repo bitach-igp/zuzime --body "<the region club-shared's ECR is in>"
gh variable set AWS_WORKLOAD_REGION    --repo bitach-igp/zuzime --body "<staging's region: envs/staging's region, eu-west-1 by default>"
```

The deploy workflow also needs the GitHub environments `staging` and `prod` (required reviewers and a wait timer on prod), the environment variable `TERRAFORM_VARS` and the environment secret `PAGER_ENDPOINT` (on both): `docs/setup/deploy.md`, "Human steps". `release.yml`'s `deploy-staging` job passes `PAGER_ENDPOINT` to `deploy.yml` by name (T-1559): by the documentation's reading, a called workflow reads no secret its caller does not pass, even from the environment its job names (unproven until a real release run). That is an edit to the workflows; the secret stays where it is, on the environment `staging`. Owner step only if the first release run still shows an empty `PAGER`: see "Human steps" item 4 in `docs/setup/deploy.md` (a repository secret is an owner decision, not a default).

| Variable | Where the value comes from | Used by |
|---|---|---|
| `AWS_CI_ROLE_ARN` | `envs/shared` output `ci_role_arn` (the non-prod role: named workflows on `main`, staging and pull requests, T-0074; pushes only `zuz-preview/*`, T-0086) | preview, deploy (`verify` only), deploy-web (staging) |
| `AWS_RELEASE_ROLE_ARN` | `envs/shared` output `release_role_arn` (T-0086: `release.yml` on `main` alone; the only role that may push `zuz/*`) | release |
| `RELEASE_ON_MERGE` | the literal `true`, set once the OIDC role works (T-1424); unset, a push to main skips `release.yml` and only a manual run releases | release (`resolve` job) |
| `AWS_STAGING_DEPLOY_ROLE_ARN` | `envs/shared` output `staging_deploy_role_arn` (T-0076: `deploy.yml` on `environment:staging` from `main` alone) | deploy (staging job, T-0090); set it last in "Roll-out of the staging deploy record" |
| `AWS_CI_ROLE_PROD_ARN` | **retired (T-0078)**: `zuz-github-ci-prod` trusts no GitHub subject (since T-0074) and, after the cut-over, only the prod pipeline's deploy build. Delete the variable once T-0079 has merged (until then `deploy.yml` and `deploy-web.yml` still name it in their prod paths, which fail at "assume the role" either way) | nothing once T-0079 merges |
| `AWS_PROD_HANDOFF_ROLE_ARN` | `envs/shared` output `prod_handoff_role_arn` (T-0078: `release.yml` on `main` alone; may only assume the pipeline's starter role) | release (`handoff` job, T-0079) |
| `AWS_PROD_PIPELINE_STARTER_ROLE_ARN` | `envs/prod-pipeline` output `starter_role_arn` (T-0084) | release (`handoff` job, T-0079) |
| `PROD_PIPELINE_NAME` | the prod pipeline's name (T-0096; the module default `zuz-prod-release` until T-1303 adds the root's `pipeline_name` output) | release (`handoff` job, T-0079) |
| `AWS_SHARED_ACCOUNT_ID` | `aws sts get-caller-identity` in club-shared | release (ECR registry), preview |
| `AWS_STAGING_ACCOUNT_ID` | `envs/shared` output `member_account_ids.staging` | preview, deploy |
| `AWS_PROD_ACCOUNT_ID` | `envs/shared` output `member_account_ids.prod` | deploy |
| `AWS_REGION` | the region `envs/shared` was applied in (its ECR, the release record, the state backend); **required**: release refuses to start without it (T-0095) | release, deploy (`verify`: the record and the source ECR), preview (ECR login, the previews' state), terraform-plan (the plan role) |
| `AWS_WORKLOAD_REGION` (T-1309; **set it only after `envs/shared` is applied with T-1309's grant**: the CI role's `EcrReleaseReplicaDescribe` statement lets `verify` describe images in the replica repositories, and without it the replica wait fails with AccessDenied on every deploy) | `envs/staging`'s `region` (eu-west-1 by default, T-1308): where staging's services, its deploy record (`/zuz/staging/*`), its site bucket and the preview stacks live, and the region of the ECR replica (T-1319). **Required**: deploy, deploy-web and preview stop at a check step naming it, and terraform-plan ends green with "no plan was made", when it is unset or is not a region name. A repository variable, never a literal in a workflow | deploy (the replica wait in `verify`, then staging's role session and profiles), deploy-web, preview (`TF_VAR_region` of the preview stacks), terraform-plan (staging's deployed tag) |

## Two CI roles: prod is reachable only from the prod environment job (T-0070)

**T-0076: a staging-deploy-only role.** Every pull-request preview job assumes `zuz-github-ci` and through it staging's `zuz-deploy`,
so the staging deploy record the prod soak gate reads (`/zuz/staging/deployed-image-tag`, `deployed-at`, `deploy-in-progress`) must
not be writable from that path. `deploy.yml`'s staging job gets its own role, `zuz-github-staging-deploy`, trusted by that one subject
alone and pinned to `main` (the GitHub environments have no protection rules on this plan, so the ref pin is what stops a branch that
edits `deploy.yml` and declares `environment: staging`). It is the only role that may assume staging's `zuz-deploy-record` (T-0089)
and the only one that writes `envs/staging.tfstate`; `zuz-github-ci` loses both. Staging's `zuz-deploy` trusts `zuz-github-ci`,
`zuz-github-ci-prod` and `zuz-github-staging-deploy`. **Cut-over:** `module "oidc"` in `envs/shared` takes
`var.staging_deploy_cutover`, true by default since T-0090 (which moved `deploy.yml`'s staging job to the new role): the `envs/shared`
apply removes `deploy.yml` on staging and `envs/staging.tfstate` from `zuz-github-ci`. The roll-out of all five cards (T-0076, T-0089,
T-0019, T-0039, T-0090) is "Roll-out of the staging deploy record" below.

**T-0089: who may write the deploy record.** After the cut-over below, only staging's `zuz-deploy-record` may write
(`ssm:PutParameter`, `ssm:DeleteParameter`) `/zuz/staging/deployed-image-tag`, `deployed-at` and `deploy-in-progress`, and only
`zuz-github-staging-deploy` may assume it (trust: `sts:AssumeRole` alone, so the job assumes it without session tags). Staging's
`zuz-deploy` carries `zuz-deploy-guard`, an explicit deny of every SSM write on the record and of everything but `iam:Get*`/`iam:List*`
on `zuz-deploy-record`; the organization SCP `zuz-guardrails` denies the same writes to every principal in a member account except
staging's `zuz-deploy-record` (`ProtectStagingDeployRecord`; service-linked roles and the management account are not bound by an SCP;
since T-1306 the policy is attached to the staging account itself, so the statement still binds staging).
Reading is unchanged: `zuz-deploy` reads the record (the prod gate as `zuz-github-ci-prod`, T-0096), and `zuz-plan` reads
`deployed-image-tag` alone. The record stays a `String` parameter written by `deploy.yml`, not a Terraform resource.
**Cut-over:** the guard and the SCP statement exist only when `staging_deploy_cutover` is true in `envs/staging` and `envs/shared`
(default true since T-0090, which moved `deploy.yml`'s record writes to `zuz-deploy-record`; the same variable in `envs/shared` also
drives T-0076's role cut-over). Until the roll-out below is applied the protections are inert and the record can still be forged from
a pull request. Once they are in
force, the SCP binds `OrganizationAccountAccessRole` too, so a stuck `deploy-in-progress` marker is cleared by a successful staging
deploy, or by the audited recovery in `docs/setup/deploy.md` (T-0090: relax the statement by a reviewed pull request applied from
club-shared, delete the marker, revert). The guard denies `zuz-deploy` the record; T-0039 (below) stops `zuz-deploy` editing its own
policies, and so dropping the guard.

**T-0039: `zuz-deploy` cannot widen its own reach.** Staging's `zuz-deploy` may create or change a `zuz-*` role only if the role
carries the permissions boundary `zuz-deploy-boundary` (no IAM write, no record write, no pass or assume of `zuz-deploy` or
`zuz-deploy-record`), may not remove a boundary, and may change nothing on itself or on the boundary; every role `envs/staging`
creates other than those two carries it. These denies are not gated on `staging_deploy_cutover`: they refuse nothing `deploy.yml`
does once the operator has applied the guarded set. That apply must come after this change merges and before the next staging deploy
(the first bootstrap apply, an operator apply, satisfies it): since T-0090 a deploy run before it stops at the guarded-set check,
before the migration and before it marks `deploy-in-progress`. Recovery: the operator apply of `envs/staging`, then run the deploy
again (`infra/terraform/README.md`, `docs/setup/deploy.md`, "The guarded set").
**Residual risk.** Neither the SCP nor the boundary
restricts service-linked roles: an SCP does not apply to them, and a service-linked role cannot carry a boundary. What is left is an
AWS service that, at a caller's request, writes an arbitrary SSM parameter through its own service-linked role; none is known, and
`zuz-deploy` may create only the service-linked roles AWS defines. Signing the record (T-0076 decision (d)) would close it. Two
smaller ones, by the card's design: a bounded role keeps `iam:PassRole` on roles other than the two (a role that trusts a service and
is broader than the boundary allows could be handed to that service; this root creates none), and the boundary's `Allow *` does not
take back the `account:` and `organizations:` actions `PowerUserAccess` withholds (the SCP denies leaving the organization). Two
more, from review (T-1271): (a) before the cut-over, `zuz-deploy` can still `UpdateAssumeRolePolicy`, `TagRole` or
`PassRole` on `zuz-deploy-record`, because T-0089's `DenyRecordRole` is gated (its policies are already covered by
`DenyUnboundedRoles`); the roll-out below compares the live role with the root before the cut-over's operator apply and stops on a
difference (step 3a, shipped with T-0090; T-1271 checked it covers (a) and added nothing), the apply reverts the trust and tags, and every later
staging deploy's guarded-set check refuses while they differ. (b) `zuz-deploy` can create a bounded `zuz-*` role with
`AdministratorAccess` that trusts an account outside the organization (or a `zuz-*` SAML provider it creates): that role can write
neither IAM nor the record, but it would be lasting access to staging outside GitHub. **T-1271 closes (b)** once `envs/shared` is
applied: the organization enables resource control policies and attaches `zuz-staging-external-trust` to the staging member account,
which denies on staging's `role/zuz-*` `sts:AssumeRole` by any principal outside the organization (`aws:PrincipalOrgID`; AWS service
principals are left alone, `aws:PrincipalIsAWSService`) and `sts:AssumeRoleWithWebIdentity` and `sts:AssumeRoleWithSAML` outright (no
staging role is federated: the GitHub OIDC roles live in club-shared, staging has no OIDC provider and `zuz-deploy` cannot create one).
Whatever such a role's trust says, nobody outside the organization can assume it. It is not gated on `staging_deploy_cutover`: every
staging role a workflow reaches is assumed by a club-shared role session, inside the organization. What it leaves: roles in prod (a
follow-up), and a role that trusts an AWS service which another account's resource could point at (a confused deputy; services are
left alone by design; AWS's `EnforceConfusedDeputyProtection`, `aws:SourceOrgID`, would be the follow-up).

`envs/shared` creates these GitHub roles in club-shared through one OIDC provider (and `zuz-github-plan`, "Terraform plan on pull
requests" below):

| Role | Trusted OIDC subjects (exact matches) | May assume | State objects |
|---|---|---|---|
| `zuz-github-ci` (`AWS_CI_ROLE_ARN`) | since T-0074, named workflows only: see "OIDC subject" below (before it: `ref:refs/heads/main`, `pull_request`, `environment:staging`); since T-0076 (once `staging_deploy_cutover` is true, T-0090) not `deploy.yml` on `environment:staging` | staging's `zuz-deploy` only (never `zuz-deploy-record`) | `preview/*` (also `envs/staging.tfstate` until `staging_deploy_cutover` is true, T-0090) |
| `zuz-github-staging-deploy` (`AWS_STAGING_DEPLOY_ROLE_ARN`, T-0076) | exactly one: `deploy.yml` on `environment:staging` from `main` (`StringEquals`, pinned to `ref:refs/heads/main` and `deploy.yml@refs/heads/main`) | staging's `zuz-deploy` and `zuz-deploy-record` (T-0089; the only role that may write the deploy record) | `envs/staging.tfstate` |
| `zuz-github-ci-prod` (no repository variable since T-0078) | none since T-0074 (before it: `environment:prod`); after T-0078's cut-over only the prod pipeline's deploy build role (`sts:AssumeRole`, not OIDC) | prod's and staging's `zuz-deploy` (the prod gate reads staging's record) | `envs/prod.tfstate` (exactly; never `envs/prod-pipeline.tfstate`) |
| `zuz-github-prod-handoff` (`AWS_PROD_HANDOFF_ROLE_ARN`, T-0078) | exactly one: `release.yml` on `main`, no environment (`StringEquals`) | the prod pipeline's starter role only | none |
| `zuz-github-release` (`AWS_RELEASE_ROLE_ARN`, T-0086) | exactly one: `release.yml` on `main`, no environment (`StringEquals`) | none | none (ECR push to `zuz/*` alone, the scan gate's reads) |

Prod's `zuz-deploy` trusts only `zuz-github-ci-prod`. Under T-0070 AWS issued credentials that reach prod only to a job whose
OIDC subject is `repo:<owner>/<repo>:environment:prod` (with immutable claims the repo field carries the ids, "Immutable claims" below), and GitHub gave a job that subject only after the `prod` environment's
rules passed (required reviewers, wait timer, deployment branches). **Since T-0074 `zuz-github-ci-prod` trusts no GitHub subject at
all** ("OIDC subject" below), so no GitHub job reaches prod; the rest of this section describes the T-0070 state. A `pull_request` run, a run on `main` and a staging job
cannot assume a prod role. Previews (`pull_request`) keep what they need: ECR push, the previews' state and staging's deploy role.
The non-prod role may change DNS records only at `staging.<root_domain>` and under it (Route 53 condition on the record names), and
its state-bucket listing and lock-table items are limited to staging's and the previews' states, so it cannot repoint prod's hostnames or
touch prod's state. **Staging's `domain` (a `TERRAFORM_VARS` value) must therefore stay under `staging.<root_domain>`.**

**This does not make prod unreachable from a pull request.** It removes the direct path (assuming a prod role). What remains,
and what the roll-out and the follow-up cards below deal with:

1. **The `prod` environment's rules are load bearing.** A workflow file on another branch or in a pull request can name `environment: prod`;
   only the environment's deployment-branch rule (selected branches: `main` only) and its required reviewers stop that job. If the
   environment is deleted or renamed, a writer's workflow naming `environment: prod` creates it again with no protection and gets the
   prod subject. Treat edits to `.github/workflows/**` as security changes (step 6).
2. **Image-tag squatting.** Before T-0086 the non-prod role (so any pull request job) had ECR `PutImage` on `zuz/*`, and a pull
   request job could push a malicious image under the tag `sha-<12 hex>` of a main commit not yet released; `release.yml` would then
   skip it as "already in ECR". **T-0086 closes that path** once `envs/shared` is applied: only `zuz-github-release` (`release.yml`
   on `main`) may push to `zuz/*`, by its own policy and by each release repository's `Deny` of every other principal (T-0075); the
   non-prod role pushes previews to `zuz-preview/*` only, and reads `zuz/*`. T-0087 refuses an existing tag whose image carries another
   commit's revision label and records each release's digests once, in a parameter only the release role can write ("The release
   record" below). What stays open: whoever can push to `main` can still change `release.yml` (no branch protection on this plan), and
   deploys still go by tag rather than by digest (T-0088).
3. **The soak gate could be forged.** `/zuz/staging/deployed-image-tag` and `deploy-in-progress` were written by staging's
   `zuz-deploy`, which any pull request job can assume, so the staging-soak check was not evidence. **T-0076, T-0089, T-0019, T-0039 and
   T-0090 close it** once "Roll-out of the staging deploy record" below is applied: only `zuz-deploy-record` may write the record, only
   `zuz-github-staging-deploy` (`deploy.yml` on `environment:staging` from `main`) may assume it, and `zuz-deploy` can neither write the
   record nor change itself, the boundary or `zuz-deploy-record`. What stays: a pull request still has staging's `zuz-deploy`, so it can
   disturb staging (run another image, stop a service) but cannot write the record; the record-write deny in the `zuz-guardrails` SCP
   arrives with T-0089 and is in force once the organization is applied (until then the IAM denies alone hold it); signing the record is
   later hardening (T-0076 decision (d)), which would also close the service-linked-role residual above; T-1271's resource control
   policy refuses a bounded role that trusts an account outside the organization.
4. **Fork pull requests.** If "Send write tokens to workflows from fork pull requests" is enabled, a fork's `pull_request` run gets the
   `pull_request` subject and so the non-prod role. Keep it off (`preview.yml` already skips forks).
5. The non-prod role (a `preview.yml` run of any pull request in this repository) can still change staging and write the previews' state, and
   the prod role can assume staging's deploy role (the prod gate needs it). T-0074 customises the OIDC subject so every subject names its
   workflow file and ref ("OIDC subject" below); prod's GitHub path closes with it, and the prod gate moves into AWS (T-0096, T-0078).

### Roll-out (needs a person with AWS admin: nothing here is applied by the pull request)

This card only changes code. Do the steps in this order, in a quiet window with no deploy running. Staging deploys and PR previews
keep working throughout. **Prod deploys stop between step 2 and step 5**, because the old role loses its prod access when
the shared root applies and prod's deploy role trusts the new role only after step 5; do steps 2 to 5 back to back. The break-glass role is unchanged if
something goes wrong.

1. Merge the pull request. Until the variable of step 3 exists, a prod deploy refuses with "Set the repository variable AWS_CI_ROLE_PROD_ARN"; staging deploys, `release.yml` and previews are unaffected (they use `AWS_CI_ROLE_ARN`, whose ARN does not change).
2. **Apply `envs/shared` first** (club-shared admin session, the same command as in step 3 above). It creates `zuz-github-ci-prod`, narrows `zuz-github-ci` (drops the `environment:prod` trust, prod's deploy role, prod's state object and lock items, and every DNS name outside `staging.<root_domain>`). Review the plan: expect one new role and its policy, and edits to the existing role's trust and policy; nothing is destroyed. Check first that staging's `domain` lies under `staging.<root_domain>`, or staging's and the previews' DNS and certificate steps fail.
3. **Then set the repository variable**: `gh variable set AWS_CI_ROLE_PROD_ARN --repo bitach-igp/zuzime --body "$(terraform output -raw ci_prod_role_arn)"` (from `envs/shared`). `AWS_CI_ROLE_ARN` stays as it is.
4. **Apply `envs/staging`** by hand with an operator session that may assume `zuz-deploy` (or `OrganizationAccountAccessRole`), same variables as before. Its deploy role now trusts both CI roles: the plan is one trust-policy change.
5. **Apply `envs/prod`** likewise. Prod's deploy role now trusts `zuz-github-ci-prod` only: one trust-policy change. From here a prod deploy works again, through the `prod` environment (until T-0074's `envs/shared` apply, after which `zuz-github-ci-prod` trusts no GitHub subject and prod is deployed only through the AWS pipeline, T-0096).
6. **GitHub settings** (Settings, Environments and Rules). On `prod`: "Deployment branches" limited to `main`, required reviewers (at least two, "Prevent self-review" ON), the wait timer, and **"Allow administrators to bypass" OFF**. On `staging`: deployment branches limited to `main`. Require review for changes under `.github/workflows/**` (a ruleset, or a CODEOWNERS entry with "Require review from Code Owners"). Leave "Send write tokens to workflows from fork pull requests" off.
7. **Prove it** (the card's check), from a throwaway branch and pull request, then delete the branch:
   - a `pull_request` workflow that runs `aws-actions/configure-aws-credentials` with `role-to-assume: <AWS_CI_ROLE_PROD_ARN>` must fail with `Not authorized to perform sts:AssumeRoleWithWebIdentity`;
   - the same with the non-prod role, then `aws sts assume-role --role-arn arn:aws:iam::<prod id>:role/zuz-deploy`, must fail with AccessDenied;
   - a `pull_request` job that declares `environment: prod` must be refused by GitHub's deployment-branch policy before it starts (the job never gets a token);
   - with the non-prod role, a Route 53 change of a record outside `staging.<root_domain>` must fail with AccessDenied;
   - then run `deploy.yml` for staging (must pass) and, when a release is due, for prod.

Rollback: re-apply the previous commit's roots in this order: `envs/prod`, then `envs/staging` (their deploy roles trust the old CI role again), then `envs/shared` last. Applying `envs/shared` first would delete the prod CI role while prod's deploy role still names it.

### Roll-out of the staging deploy record (T-0076, T-0089, T-0019, T-0039, T-0090)

Needs a club-shared admin session, an operator session in staging (`OrganizationAccountAccessRole`) and a GitHub admin. The pull
requests applied nothing; do this once all five are merged (T-0076 #605, T-0089 #610, T-0019 #609, T-0039 #622, T-0090), with T-0087's
and T-0088's grants in `envs/shared` (no release record, no deploy).

Why this order:

- **`envs/shared` before `envs/staging`.** Staging's `zuz-deploy` and `zuz-deploy-record` name `zuz-github-staging-deploy` as a
  principal in their trust policies, and IAM refuses a trust policy that names a role that does not exist; `envs/shared` creates it.
- **The repository variable `AWS_STAGING_DEPLOY_ROLE_ARN` last.** It arms the staging job: until it is set, every staging deploy stops
  at its check step, before any AWS call. And a run that gets further before the operator apply of step 3 stops at the guarded-set
  check, which comes before the in-progress mark. So no step of this roll-out, and no deploy started in the middle of it, can leave a
  `deploy-in-progress` mark that only `zuz-deploy-record` could clear.
- **No staging deploy running during steps 2 and 3.** A run started before T-0090 merged runs the old `deploy.yml`: it writes the record
  as `zuz-deploy` and holds `zuz-github-ci`. Step 2 takes `envs/staging.tfstate` from that role and adds the SCP statement; step 3 adds
  the guard. Under either, that run's last `delete-parameter` is refused and its mark is stranded.

Steps:

1. **Quiet window.** No `deploy.yml` run in progress or queued (`gh run list --repo bitach-igp/zuzime --workflow deploy.yml --status
   in_progress`, and again with `--status queued`); start none until step 5. Note whether `/zuz/staging/deploy-in-progress` exists (an
   earlier failed deploy): leave it, step 5's deploy clears it through `zuz-deploy-record`.
2. **Apply `envs/shared`** (club-shared admin session, the command in "One-time setup", step 3; `staging_deploy_cutover` at its default,
   true). Expect: `zuz-github-staging-deploy` and its policy (created, if T-0076's apply has not already made them); `zuz-github-ci`'s
   trust loses the `deploy.yml` `environment:staging` subject and its policy loses `envs/staging.tfstate`; `zuz-guardrails` gains
   `ProtectStagingDeployRecord`; T-1271: the organization's `enabled_policy_types` gains `RESOURCE_CONTROL_POLICY`, and the resource
   control policy `zuz-staging-external-trust` and its attachment to the staging account are created. Nothing is destroyed. Anything
   else in the plan: stop and find out why.
3. **Apply `envs/staging` as an operator** (`-var assume_role_name=OrganizationAccountAccessRole`, `infra/terraform/README.md` step 4,
   the guarded set; the same values as `TERRAFORM_VARS`). Pass the tag staging runs now (`/zuz/staging/deployed-image-tag`) as
   `image_tag` and that tag's release-record digests as `image_digests` (`/zuz/release/images/<tag>`, its `images`), so no service rolls.
   - 3a. **If `zuz-deploy-record` already exists, check it has not drifted first** (T-1271 (a): before the guard, `zuz-deploy` could
     still change its trust, tags or `PassRole` it). Compare `aws iam get-role --role-name zuz-deploy-record` (trust: one `Allow` of
     `sts:AssumeRole` for `zuz-github-staging-deploy` in club-shared and nothing else; `MaxSessionDuration` 3600; no boundary; tags)
     with `terraform state show aws_iam_role.deploy_record`; `aws iam list-role-policies --role-name zuz-deploy-record` must be exactly
     `zuz-deploy-record`, whose document (`aws iam get-role-policy`) allows only `ssm:PutParameter` and `ssm:DeleteParameter` on the
     three record parameters; `aws iam list-attached-role-policies --role-name zuz-deploy-record` must be empty (Terraform does not see
     an attached policy it does not manage). In the plan, `aws_iam_role.deploy_record` and `aws_iam_role_policy.deploy_record` must be
     unchanged (or created, on a first apply). **Any difference: stop.** Find who made it in the organization CloudTrail
     (`UpdateAssumeRolePolicy`, `TagRole`, `PutRolePolicy`, `AttachRolePolicy` on `zuz-deploy-record`), treat it as an incident, detach
     any attached policy by hand, and only then apply, which reverts the trust, the tags and the inline policy.
   - Expect: `aws_iam_role_policy.deploy_guard[0]` (`zuz-deploy-guard`) created, plus whatever of T-0089's and T-0039's guarded set is
     not applied yet (`zuz-deploy-record`, `zuz-deploy-boundary`, `zuz-iam-scope` changes, boundaries on the other roles). No task
     definition or service change: if the plan rolls a service, the tag or digests are not the ones staging runs; stop.
4. **Set the repository variable**: `gh variable set AWS_STAGING_DEPLOY_ROLE_ARN --repo bitach-igp/zuzime --body "$(terraform output -raw
   staging_deploy_role_arn)"` (from `envs/shared`). It must differ from `AWS_CI_ROLE_ARN` and `AWS_CI_ROLE_PROD_ARN`.
5. **Run a staging deploy** (the tag staging runs, or a new release). It must pass: the guarded-set step says "The plan changes nothing
   in the guarded set", and at the end `/zuz/staging/deployed-image-tag` and `deployed-at` are written and `deploy-in-progress` is gone.
6. **Post-apply check** (below).

**If a step fails halfway:**

- **Step 2 or 3 stops partway** (Terraform applies resource by resource): staging deploys are disarmed (step 4 not done) and nothing can
  be marked, so there is no hurry. Fix the cause and apply the same root again until its plan is clean. A stopped step 3 can leave the
  guard without everything else; the next apply finishes it.
- **Step 4 has a wrong value:** an unset value, or one equal to another CI role, is refused at the check step; any other wrong ARN fails
  at the OIDC step. Both are before any change.
- **Step 5 fails before the mark** (credentials, profiles, account check, previous tag, `terraform init`, the guarded-set check):
  nothing changed and nothing is marked; fix and run again. `Not authorized to perform sts:AssumeRoleWithWebIdentity`: the
  staging-deploy role's subject (step 2, "OIDC subject" above). AccessDenied assuming `zuz-deploy`: step 3 not applied. The guarded-set
  refusal: step 3 incomplete, or a guarded role drifted (3a).
- **Step 5 fails at the mark** (AccessDenied on `put-parameter` through `record`): `zuz-deploy-record` is missing or its trust or policy
  is wrong (step 3), or the SCP exemption does not name it (step 2). The write failed, so nothing is marked; fix and run again.
- **Step 5 fails after the mark** (migration, apply, services, smoke): the mark stays and the prod gate refuses staging. Fix and run a
  staging deploy again (the previous tag is a rollback); its success clears the mark. If no staging deploy can succeed, use the audited
  recovery in `docs/setup/deploy.md`, "A stuck deploy-in-progress mark". If the record was written but the delete failed, run the same
  tag again.
- **Backing the cut-over out:** revert T-0090 by pull request (the old `deploy.yml` and both defaults false); then, before any staging
  deploy, apply `envs/shared` and, as an operator, `envs/staging` (the guard is in the guarded set). The old `deploy.yml` writes the
  record as `zuz-deploy`, which the guard and the SCP refuse, so a run before both applies would strand its mark.

**Post-apply check** (the owner, once all five cards are applied; no AWS account exists for CI to run it). Each probe that must fail
must fail with AccessDenied, not with another error:

- from a `zuz-github-ci` session (a `preview.yml` run, or an operator chaining the same roles) through staging's `zuz-deploy`:
  `aws ssm put-parameter --name /zuz/staging/deployed-image-tag --type String --overwrite --value sha-000000000000` and
  `aws ssm delete-parameter --name /zuz/staging/deploy-in-progress` both get AccessDenied, and `aws sts assume-role --role-arn
  arn:aws:iam::<staging id>:role/zuz-deploy-record --role-session-name probe` gets AccessDenied (from `zuz-github-ci` and from
  `zuz-deploy`);
- as `zuz-deploy` (T-0039): `aws iam put-role-policy --role-name zuz-deploy …`, `aws iam update-assume-role-policy --role-name
  zuz-deploy-record …` and `aws iam create-role --role-name zuz-x-probe …` without `--permissions-boundary` all get AccessDenied; the
  same `create-role` with `--permissions-boundary <envs/staging output deploy_boundary_arn>` succeeds (then delete `zuz-x-probe`);
- a staging deploy run writes the record and clears the mark (step 5);
- T-1271: `aws organizations list-policies-for-target --target-id <staging id> --filter RESOURCE_CONTROL_POLICY` (club-shared) lists
  `zuz-staging-external-trust` and `RCPFullAWSAccess`. If the owner has an AWS account outside the organization: as `zuz-deploy`,
  create `zuz-x-probe` with `--permissions-boundary <envs/staging output deploy_boundary_arn>` and a trust naming that account (IAM
  accepts it), then from that account `aws sts assume-role --role-arn arn:aws:iam::<staging id>:role/zuz-x-probe --role-session-name
  probe` must get AccessDenied with "explicit deny in a resource control policy"; delete `zuz-x-probe`. The staging deploy of step 5
  passing shows the organization's own roles are not refused.
- T-1298 (first apply of the service statement; staging only): the RCP's `DenyServiceAssumeRoleFromOutsideOrganization` refuses a
  service's `sts:AssumeRole` that carries an `aws:SourceAccount` and an `aws:SourceOrgID` other than the organization's. Right after
  the apply, confirm every staging `zuz-*` role a service assumes still assumes: force a new ECS deployment of the staging API and
  worker (`aws ecs update-service --force-new-deployment`; the tasks must reach RUNNING, so the task execution and task roles
  assume), run an AWS Backup on-demand job (backup role), check the RDS instance's Enhanced Monitoring metrics keep arriving
  (monitoring role), that VPC flow logs keep delivering (flow-log role), that a migrate task runs (`modules/migrate-task`'s roles) and that a
  preview deploys and reaches RUNNING (the preview ECS roles, `envs/staging/preview.tf`); wait a few minutes after the apply for the
  policy to propagate before calling it a pass. CloudTrail's `AssumeRole` events for those roles show no
  `errorCode` AccessDenied. Open until this passes: whether a service's `sts:AssumeRole` carries `aws:SourceOrgID` /
  `aws:SourceAccount`, and whether the RCP governs it at all. **Rollback:** detach `zuz-staging-external-trust` from the staging
  account (`aws organizations detach-policy --policy-id <id> --target-id <staging id>`, club-shared), or revert the statement by
  pull request and re-apply `envs/shared`; RCPFullAWSAccess stays attached. Detaching also removes T-1271's outside-organization deny, and the next `envs/shared` apply
  re-attaches the whole policy, so the detach is a stopgap: the revert pull request must merge before any further `envs/shared` apply.
- a deploy whose plan would change the guarded set stops at the guarded-set check: as the operator, `aws iam update-role --role-name
  zuz-deploy-record --max-session-duration 7200`, run a staging deploy (it stops at "This deploy would change the guarded set
  (aws_iam_role.deploy_record)" with no `deploy-in-progress` mark), set it back to 3600 and run the deploy again.

Follow-up cards (not built here): [T-0074](../../specs/tasks/T-0074.md) customise the OIDC subject claim (built: "OIDC subject" below), [T-0075](../../specs/tasks/T-0075.md) split ECR so a pull request cannot squat a release tag, [T-0076](../../specs/tasks/T-0076.md) make the staging deploy record unwritable by the PR role.

## OIDC subject: every subject names its workflow and branch (T-0074)

GitHub's default OIDC subject names the repository and one context (`ref:refs/heads/<branch>`, `pull_request` or
`environment:<name>`), never the workflow. A trust on `environment:staging` therefore accepted any workflow from any branch that declared
that environment, and `pull_request` accepted every workflow of every pull request. T-0074 customises the repository's subject template so
each subject also carries the ref and the workflow file, and `modules/oidc` trusts exactly the workflows that need each role.

**Owner decision (taken by applying this).** The template is one setting for the whole repository: it changes the `sub` of **every** job,
so every trust that names a subject of this repository must use the new shape. `modules/oidc` is the only such trust (no other root or
account trusts this repository's OIDC tokens). Applying this card also removes GitHub's last path to prod (below). The template is:

```sh
gh api -X PUT repos/bitach-igp/zuzime/actions/oidc/customization/sub --input - <<'JSON'
{"use_default": false, "include_claim_keys": ["repo", "context", "ref", "job_workflow_ref"]}
JSON
gh api repos/bitach-igp/zuzime/actions/oidc/customization/sub   # check: the same four keys, in this order
```

The keys and their order are `local.subject_claim_keys` in `modules/oidc/main.tf`; change both together or every role stops matching.
The owner set this template in the GitHub UI on 2026-12-13 (`repo, context, ref, job_workflow_ref`, `use_default` false); the `gh api -X PUT`
stays as the reproducible form. GitHub also forces immutable subject claims on this repository (created or renamed after 2026-07-15; the
UI checkbox is greyed and on), so the `repo` claim carries the owner and repository ids and neither `use_default` nor `include_claim_keys`
can remove them ("Immutable claims" below).

**The subject shapes are verified.** GitHub documents a customised subject for one case only, a job on an environment; the other shapes
were inferred until **2026-12-13**, when the T-0074 step-3 probe printed the real `sub` of every kind of job (PRs #946 and #947, removed in
#950). The verified shape of every job's subject is

```
repo:<owner>@<owner id>/<repo>@<repository id>:<context>:ref:<ref>:job_workflow_ref:<owner>/<repo>/.github/workflows/<file>@<ref>
```

The `repo` claim carries the ids; `job_workflow_ref` keeps the plain `<owner>/<repo>` path. `R` below is the `repo` claim, `bitach-igp@343408109/zuzime@1421863659`.

| Role | Workflow and context | Subject after `repo:R:` (verified 2026-12-13) | Match |
|---|---|---|---|
| `zuz-github-release` (T-0086; `zuz-github-ci` before it) | `release.yml`, push on `main`, no environment | `ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:<owner>/<repo>/.github/workflows/release.yml@refs/heads/main` | exact, and the role's only subject |
| `zuz-github-ci` | `deploy.yml` (`verify`), `workflow_dispatch` from `main`, no environment | the same with `deploy.yml` | exact |
| `zuz-github-ci` | `deploy-web.yml` on `environment: staging`, run from `main` | `environment:staging:ref:refs/heads/main:job_workflow_ref:<owner>/<repo>/.github/workflows/deploy-web.yml@refs/heads/main` | exact |
| `zuz-github-staging-deploy` (T-0076) | `deploy.yml` on `environment: staging`, run from `main` | the same with `deploy.yml` | exact, and the role's only subject |
| `zuz-github-ci` | `preview.yml` on a pull request that carries the `preview` label (opened, synchronize, reopened, closed, labeled, unlabeled; T-1384) | `pull_request:ref:refs/pull/*/merge:job_workflow_ref:<owner>/<repo>/.github/workflows/preview.yml@refs/pull/*/merge` | `StringLike`, the PR number the only wildcard (an opened pull request and one closed unmerged) |
| `zuz-github-ci` (T-1531) | `preview.yml` on a pull request that was **merged**, then closed (or labelled): its `ref` is the BASE branch | `pull_request:ref:refs/heads/main:job_workflow_ref:<owner>/<repo>/.github/workflows/preview.yml@refs/heads/main` | exact (`StringEquals`), `preview.yml` only; used by the teardown, and `preview.yml` never deploys a merged pull request |
| `zuz-github-preview-app` (T-1482) | `preview-app.yml`, push or `workflow_dispatch` on `main`, no environment | the same shape as the release row with `preview-app.yml` | exact, one value per `preview_app_subjects` entry |
| `zuz-github-plan` | `terraform-plan.yml` on a pull request | the same pattern with `terraform-plan.yml` | `StringLike`, as above |
| `zuz-github-ci-prod` | none | **no GitHub subject in any shape**: before T-0078's cut-over an `Allow` for the account root alone, overridden by a `Deny` of every principal; after it one `Allow` for the prod pipeline's deploy build role alone | none |
| `zuz-github-prod-handoff` (T-0078) | `release.yml`, push on `main`, no environment | the same subject as `zuz-github-release` (a different role) | exact, and the role's only subject |

The non-prod list is the module variable `ci_workflow_subjects` (a file name and `ref:refs/heads/main`, `pull_request` or
`environment:<name>`; anything naming prod, another branch, a path or a wildcard is refused). A new workflow that needs AWS gets an entry
there, in its own reviewed pull request.

A pull request merged into another base branch carries that branch's ref in its `ref` claim and matches nothing: its preview teardown fails at
"assume the role". Previews are for pull requests into `main`; that is accepted.

**StringLike's `*` matches any characters, `:` included.** `refs/pull/*/merge` would also match `refs/pull/1:environment:prod/merge`,
so a `*` in a subject pattern could in principle swallow extra `:`-separated fields. It is safe here only because GitHub, not the
workflow, sets the `ref` claim, and GitHub encodes a `:` inside a claim value as `%3A`, so no token carries an unencoded `:` in the PR
number's place. `oidc.tftest.hcl` models `*` this way (an anchored regex in which `*` is `.*`) and proves that no non-prod or plan pattern
matches any prod subject.

**What it closes.** A workflow on another branch, a different workflow on `main` or in a pull request, and a job on another branch that
declares `environment: staging` all fail `AssumeRoleWithWebIdentity`. Because the template carries `ref` as well as `job_workflow_ref`, a
workflow on another branch that calls `release.yml@main` as a reusable workflow does not get `release.yml`'s subject either.

**Prod: no GitHub subject at all.** `zuz-github-ci-prod` trusts no GitHub OIDC subject, in the default shape or the customised one: its
trust policy is one `Allow` of `sts:AssumeRole` to club-shared's own account root (taken from data sources; no Federated principal, no
GitHub provider, no condition), there only so the document has the shape IAM accepts, plus a `Deny` of every `sts:AssumeRole*`,
`SetSourceIdentity` and `TagSession` for every principal. An explicit `Deny` overrides any `Allow`, so nobody, the account's own
principals included, can assume the role. After T-0078's cut-over the document is instead one `Allow` of `sts:AssumeRole` for the
prod pipeline's deploy build role alone, still with no Federated principal ("Prod pipeline roles" below). A precondition fails the plan
if the prod trust is ever anything but one of those two shapes. This does
**not** depend on the template. Resetting the template to GitHub's default (`use_default=true`), an admin's reset, or an apply before the
template is set leaves prod closed, which matters because the `prod` GitHub environment has no protection rules on this plan: a
default-shape `environment:prod` trust would let any writer's workflow that names `environment: prod` assume the prod role.
`oidc.tftest.hcl` asserts that no GitHub subject, the default-shape `environment:prod` included, can assume the prod role. **From the
`envs/shared` apply on, GitHub has no prod deploy path** (`deploy.yml`'s prod job and `deploy-web.yml`'s prod publish fail at "assume the
role"). Prod is reached only through the AWS CodePipeline with a manual approval (T-0096); T-0078 re-trusts the prod role to that
pipeline's deploy build and adds `zuz-github-prod-handoff`, which may only start that pipeline and trusts `release.yml` on `main` in this
shape (`format(local.main_subject_format, "release.yml")`); T-0079 removes the `prod` options from the workflows.

**What it does not close.** The trust pins the workflow file's **path** and ref, **not its contents**. Whoever can open a pull request
can edit `preview.yml` (or `terraform-plan.yml`) in it, and that run then gets the preview role, `zuz-github-ci`, which is read-write
(ECR push to the preview repositories only since T-0086, previews' and staging's state, staging's deploy role), or the read-only plan role. That is accepted: previews are already
controlled by the pull request's own code. Whoever can push to `main` (no branch protection on this plan) can edit `release.yml` or
`deploy.yml`. Naming the workflow stops other workflows and other branches from borrowing a role; the roles' permissions stay the main
control (T-0075, T-0076 and the prod pipeline deal with the rest). Since T-1531 the subject carries the owner and repository ids
(GitHub forces immutable claims here), so a rename alone no longer changes it beyond the name part.

### Immutable claims (T-1531)

`modules/oidc` takes the repository twice: `github_repository` (`owner/repo`, for the `job_workflow_ref` path) and the required
`github_repository_subject` (the exact `repo` claim, `<owner>@<owner id>/<repo>@<repository id>`; no default, no wildcard, and its names
must equal `github_repository`'s). `envs/shared` declares both. The owner's tfvars line (not committed, beside `github_repository`):

```
github_repository_subject = "bitach-igp@343408109/zuzime@1421863659"
```

The ids come from the probe's `sub`, or from `gh api repos/bitach-igp/zuzime --jq '"\(.owner.login)@\(.owner.id)/\(.name)@\(.id)"'`. A rename changes
the name part only, a transfer or a delete-and-recreate changes the ids; either way, edit the line and re-apply `envs/shared`. The release
build failed at "Assume the release role (OIDC)" (`Not authorized to perform sts:AssumeRoleWithWebIdentity`) because the roles trusted the
plain-name shape. `prod-pipeline` keeps `github_repository` alone (`codeconnections:FullRepositoryId` is `owner/repo`, not an OIDC claim).
The AWS setup note outside this repository (`dev/aws-account-setup.md`) is updated by the owner from this line.

### Roll-out (owner, AWS admin and GitHub admin; the pull request applies nothing)

The verifications (steps 3 and 4) are **mandatory and come before any apply**, whether or not an AWS account exists yet. If `envs/shared` has
already been applied, steps 2 to 5 refuse every OIDC job in between (the old trust does not match new-shape tokens), so do them in a quiet
window with no workflow running, back to back; the throwaway workflow of step 3 needs no AWS access.

1. Merge the pull request. Apply nothing yet.
2. **Set the template** (the `gh api -X PUT` above) and read it back.
3. **Verify the real subjects against the module's.** On a throwaway branch, add `.github/workflows/oidc-sub-probe.yml` that prints the
   decoded token's `sub` and **never the token itself**:

   ```yaml
   name: oidc-sub-probe
   on:
     push: { branches: [main] }
     pull_request: { types: [opened, closed] }
     workflow_dispatch: {}
   permissions: { id-token: write, contents: read }
   jobs:
     plain:
       runs-on: ubuntu-latest
       steps:
         - name: Print the decoded sub (the token itself is masked and never printed)
           run: |
             set -euo pipefail
             token=$(curl -sS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
               "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=sts.amazonaws.com" | jq -r .value)
             echo "::add-mask::$token"
             printf '%s' "$token" | python3 -c 'import sys,json,base64;p=sys.stdin.read().split(".")[1];p+="="*(-len(p)%4);print("sub:",json.loads(base64.urlsafe_b64decode(p))["sub"])'
     staging:
       if: github.event_name != 'pull_request'
       runs-on: ubuntu-latest
       environment: staging
       steps:
         - name: Print the decoded sub on environment staging (the token itself is masked and never printed)
           run: |
             set -euo pipefail
             token=$(curl -sS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
               "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=sts.amazonaws.com" | jq -r .value)
             echo "::add-mask::$token"
             printf '%s' "$token" | python3 -c 'import sys,json,base64;p=sys.stdin.read().split(".")[1];p+="="*(-len(p)%4);print("sub:",json.loads(base64.urlsafe_b64decode(p))["sub"])'
   ```

   Collect six subjects, from two throwaway pull requests that both carry the probe:
   - **a pull request**: open pull request A (`plain` on `opened`);
   - **a closed pull request**: close A **unmerged** (`plain` on `closed`, the event `preview.yml` destroys on when a state object for the PR exists);
   - **a merged-then-closed pull request**: open pull request B and **merge** it (`plain` on `closed` with `merged: true`);
   - **a push on `main`**: B's merge pushes the probe to `main` (`plain` on the push);
   - **a staging environment job**: the `staging` job of that push;
   - **a `workflow_dispatch` run**: run the probe from `main` (`gh workflow run oidc-sub-probe.yml --ref main`; its `plain` job).

   Then print the module's rendered subjects, offline (no AWS call, no
   state; the ARNs are placeholders the module only validates):

   ```sh
   cd infra/terraform/modules/oidc && terraform init -backend=false -input=false >/dev/null
   echo '{ exact = local.ci_exact_subjects, pull_request = local.ci_pull_request_patterns, plan = local.plan_subject_pattern }' |
     terraform console -var github_repository=bitach-igp/zuzime -var github_repository_subject=bitach-igp@343408109/zuzime@1421863659 -var 'ecr_repository_arns=[]' -var 'assumable_role_arns=[]' \
       -var prod_deploy_role_arn=arn:aws:iam::000000000002:role/zuz-deploy -var staging_domain=staging.example.com \
       -var state_bucket_arn=arn:aws:s3:::placeholder -var state_lock_table_arn=placeholder -var state_kms_key_arn=placeholder \
       -var plan_assumable_role_arn=arn:aws:iam::000000000001:role/zuz-plan
   rm -rf .terraform .terraform.lock.hcl
   ```

   With `oidc-sub-probe.yml` in place of the real file name, the push subject must equal the `release.yml` entry of `exact`, the
   `workflow_dispatch` subject the `deploy.yml` entry without an environment (the `verify` job), the staging subject the `deploy.yml`
   staging entry, and the three pull-request subjects (opened, closed unmerged, merged then closed) must match the `preview.yml` pattern of
   `pull_request` with the PR number in place of `*` (and nothing else differing); the table above holds the verified subjects. **Apply only when all six match.** If any differs,
   stop (nothing has been applied yet): reset the template (`-F use_default=true`), and fix `modules/oidc` in a new pull request before
   trying again. Delete the probe from `main` and both throwaway branches afterwards.
4. **Validate the prod trust policy with IAM Access Analyzer.** Render the exact `zuz-github-ci-prod` trust document from a plan of
   `envs/shared` (club-shared admin session; a plan changes nothing, but it is not offline: the account id in the document comes from
   `aws_caller_identity`, so `terraform console` cannot render it without credentials), then validate it:

   ```sh
   cd infra/terraform/envs/shared
   terraform plan -out=tfplan.oidc   # same variables as the apply in "One-time setup", step 3
   terraform show -json tfplan.oidc |
     jq -r '.resource_changes[] | select(.address == "module.oidc.aws_iam_role.ci_prod") | .change.after.assume_role_policy' > trust_prod.json
   rm tfplan.oidc
   aws accessanalyzer validate-policy --policy-type RESOURCE_POLICY \
     --validate-policy-resource-type AWS::IAM::AssumeRolePolicyDocument --policy-document file://trust_prod.json \
     --query 'findings[?findingType==`ERROR`]'
   rm trust_prod.json
   ```

   The document must be the account-root `Allow` plus the `Deny` of `*` and nothing else, and the query must print `[]` (no `ERROR`
   finding; read any warnings). **Apply only when it does.**
5. **Apply `envs/shared`** (club-shared admin session, the command in "One-time setup", step 3; if no account exists yet, this is its
   first apply). Expect in-place edits to the trust policies of `zuz-github-ci` and `zuz-github-plan`, and `zuz-github-ci-prod`'s trust
   replaced by the account-root `Allow` plus the `Deny` of every principal (GitHub's prod deploy stops here); nothing else.
   **If the `zuz-github-ci-prod` trust update fails** (a partial apply: the other roles' trusts may already be in the new shape), **do not
   reset the template**. With the default template, a prod trust still on the old `environment:prod` would be reachable by any writer's
   workflow naming `environment: prod`. Keep the customised template (under which no token carries that default-shape subject) and fix
   forward: correct the prod trust in a new pull request and apply again.
   **Status of this roll-out (2026-12-13).** Step 1 done (merged). Step 2 done: the owner set the template in the UI. Step 3 done: the probe
   PRs #946 and #947 printed the real subjects (the table above); the six comparisons found two differences, the `repo` claim (ids) and the
   merged pull request's ref, both fixed by T-1531, so the comparison command now passes `-var github_repository_subject=...` and compares
   against the table. Step 4 (Access Analyzer on the prod trust) still applies: the prod trust is identical before and after T-1531. Step 5 is
   T-1531's re-apply, which the owner runs as below. Step 6 follows it, and its CloudTrail check now also shows the merged-PR subject for a
   preview teardown.
5a. **T-1531's apply (owner, after merge; the card applies nothing).** Add the line `github_repository_subject = "bitach-igp@343408109/zuzime@1421863659"`
   to `~/shared.tfvars` (the file that already holds `github_repository`). Work in `infra/terraform/envs/shared`, in CloudShell with the
   club-shared admin session. T-1482 (the standing preview, `zuz-github-preview-app`) has its own roll-out order; do not bundle it here. A
   module-level `-target=module.oidc` would also plan `module.ecr` (the module takes `module.ecr.preview_repository_arns`), so before T-1482 is
   applied it would show T-1482's ECR changes and `zuz-github-ci`'s state-key narrowing; hence the check first.

   First: `aws iam get-role --role-name zuz-github-preview-app --query Role.RoleName --output text`. It prints `zuz-github-preview-app` if the role
   exists, and fails with `NoSuchEntity` ("An error occurred (NoSuchEntity) when calling the GetRole operation: The role with name
   zuz-github-preview-app cannot be found") if it does not.

   - **The role EXISTS (T-1482 applied):** plan the module:
     `terraform plan -target=module.oidc -var-file=$HOME/shared.tfvars -var-file=$HOME/shared-mail.tfvars.json -out=oidc.tfplan`
     Expect exactly six in-place `assume_role_policy` edits (the trust policies of `zuz-github-ci`, `zuz-github-release`,
     `zuz-github-prod-handoff`, `zuz-github-staging-deploy`, `zuz-github-plan` and `zuz-github-preview-app`; the subjects now carry the ids and
     `zuz-github-ci` gains the one merged-PR subject), and nothing else.
   - **The role does NOT exist (T-1482 not applied):** target the five existing roles one by one, never the module:
     `terraform plan -var-file=$HOME/shared.tfvars -var-file=$HOME/shared-mail.tfvars.json -target=module.oidc.aws_iam_role.ci -target=module.oidc.aws_iam_role.release -target=module.oidc.aws_iam_role.handoff -target=module.oidc.aws_iam_role.staging_deploy -target=module.oidc.aws_iam_role.plan -out=oidc.tfplan`
     Expect exactly five in-place `assume_role_policy` edits, and nothing else. Abort on anything else, including any change to
     `aws_iam_role.ci_prod` or `aws_iam_role.preview_app`. Leave `zuz-github-preview-app` to T-1482's roll-out (it then trusts the immutable
     subject from its first apply, because `envs/shared` takes the new variable).

   Check the saved plan before applying; this prints every address that changes and its action:
   `terraform show -json oidc.tfplan | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions|join("+")) \(.address)"'`
   Expected output, one line each, order may differ. Role exists (six lines):
   ```
   update module.oidc.aws_iam_role.ci
   update module.oidc.aws_iam_role.release
   update module.oidc.aws_iam_role.handoff
   update module.oidc.aws_iam_role.staging_deploy
   update module.oidc.aws_iam_role.plan
   update module.oidc.aws_iam_role.preview_app
   ```
   Role absent: the same without the `preview_app` line (five lines). Any other line, any `create`, `delete`, `delete+create` or `read`
   action, a different address, or a missing one: abort. The roles' dependencies (the trust policy documents, a data source with no
   change, and the OIDC provider) are pulled into the plan and refreshed; they must not appear in the output above (a change to
   `aws_iam_openid_connect_provider.github` would, and means abort). Then `terraform apply oidc.tfplan` (the saved plan, never a fresh one).
   A full `envs/shared` plan can follow later, after T-1482's roll-out. Then re-run the failed release build (`release.yml` from `main`).
   Until the apply every OIDC job (release, deploy verify, deploy-web, preview, plan, prod handoff) still fails at "assume the role". The
   repository is public, so fork pull requests get no `id-token`; confirm "Send write tokens to workflows from fork pull requests" is off (a
   private-repo setting; check it before the repository is ever made private).
6. Prove it, from a throwaway branch and pull request (then delete them):
   - `release.yml` started from `main` assumes `AWS_CI_ROLE_ARN`; the same workflow started from the throwaway branch fails at
     "Assume the CI role" with `Not authorized to perform sts:AssumeRoleWithWebIdentity`;
   - the pull request's preview and Terraform plan run; a new workflow in that pull request that assumes `AWS_CI_ROLE_ARN` or
     `TF_PLAN_ROLE_ARN` fails the same way;
   - a `pull_request` job that declares `environment: prod` and assumes `AWS_CI_ROLE_PROD_ARN` fails the same way (if GitHub starts it),
     and so does `deploy.yml` for prod from `main`;
   - in club-shared's CloudTrail, the `AssumeRoleWithWebIdentity` events of the passing runs show the subjects step 3 printed;
   - `aws iam get-role --role-name zuz-github-ci-prod --query Role.AssumeRolePolicyDocument` shows the account-root `Allow` and the `Deny`.

Rollback (**staging, previews and the plan role only**): `gh api -X PUT repos/bitach-igp/zuzime/actions/oidc/customization/sub -F use_default=true`,
then, back to back, apply `envs/shared` with a fix whose non-prod and plan trusts use the default shape again **and whose prod role keeps
its `Deny`**. The reset is safe only once `zuz-github-ci-prod` has no GitHub trust (step 5 done, including the prod trust update): with the default template, a prod trust of
`environment:prod` would be reachable by any writer's workflow that names `environment: prod`, because the environment is unprotected on
this plan. So never roll back by re-applying the commit before this card: that brings the old `environment:prod` prod trust back.

## Prod pipeline roles (T-0078)

`envs/shared` holds the two shared-account roles of the AWS prod pipeline (T-0096):

- `zuz-github-ci-prod` keeps its name and permissions (prod's state, the release record, the zone, prod's and staging's `zuz-deploy`)
  but is no longer a GitHub role. With `prod_pipeline_cutover=true` it trusts exactly one principal, the pipeline's deploy build role
  (`zuz-prod-pipeline-deploy` in prod's account, T-0084), for `sts:AssumeRole`. Its state is exactly `envs/prod.tfstate`, never
  `envs/prod-pipeline.tfstate`, so a deploy cannot rewrite the pipeline that approved it. The deploy roles in `envs/prod` and
  `envs/staging` trust it by ARN, so they do not change.
- `zuz-github-prod-handoff` trusts `release.yml` on `main` (no environment) and may only `sts:AssumeRole` the pipeline's starter role
  (`zuz-prod-pipeline-start`, T-0084), which may only `StartPipelineExecution`, `GetPipelineExecution` and `ListPipelineExecutions` on
  that one pipeline. Neither role can read or change the pipeline's definition, its CodeBuild projects, the artifact store or an
  approval, and since the T-0096 review no pipeline action reads a pipeline variable, so the starter's `--variables` reach no build.
  The starter's `--source-revisions` picks the commit, which Verify checks (on `main`, reviewed provenance) before an approver sees it.
  The starter's trust allows `sts:AssumeRole` only, not `sts:TagSession`: T-0079's chained step must skip session tagging.

Both pipeline ARNs are composed from prod's account id (the one `deploy_role_arns["prod"]` uses) and T-0084's default names; the
module refuses them in club-shared or outside prod's account, and refuses a handoff role name equal to another role's.

**Apply order.** IAM refuses a trust policy that names a role that does not exist yet, and the two roots name each other's roles
(the starter trusts the handoff role; the prod CI role trusts the deploy build role). So:

1. Apply `envs/shared` with the default `prod_pipeline_cutover=false`: it creates `zuz-github-prod-handoff` and leaves the prod CI role
   on T-0074's closed trust. Set `AWS_PROD_HANDOFF_ROLE_ARN`. This step is safe at any time and changes no deploy path.
2. Apply `envs/prod-pipeline` (T-0081, T-0084, T-0096), which creates the starter and deploy build roles.
3. **Only once T-1302 (the deploy body) is applied** to `envs/prod-pipeline`, apply `envs/shared` with `-var prod_pipeline_cutover=true`.
   Expect exactly one change: `zuz-github-ci-prod`'s trust, in place (the role is not recreated). From here the pipeline's Deploy stage
   can assume it; until then the Deploy stage fails at `AssumeRole`, which is a refusal, not a deploy. Back-out: apply with `false`.

GitHub has no prod deploy path from T-0074's apply on, whatever this card's state: the `prod` paths of `deploy.yml` and `deploy-web.yml`
fail at `AssumeRoleWithWebIdentity` (intended; T-0079 removes them). Neither step above changes that. Check after step 3:
`aws iam get-role --role-name zuz-github-ci-prod --query Role.AssumeRolePolicyDocument` shows one `Allow` naming
`zuz-prod-pipeline-deploy` and nothing else.

**Limit.** The trust names the deploy build role's ARN. Anyone with administrator rights in the prod account (which holds legacy
workloads) could change that role's own trust and then reach this one. T-0085's guard denies trust and policy edits on
`zuz-prod-pipeline*` roles to the principals it is attached to, T-0083 finds the rest, and an SCP (Group A) is the full answer.

## Terraform plan on pull requests (T-0094)

`.github/workflows/terraform-plan.yml` runs `terraform plan -lock=false` of `infra/terraform/envs/staging` on every pull request that
touches `infra/**` (or the workflow itself) and posts the plan as one pull-request comment, updated in place on every push (a hidden
marker finds it; a long plan is truncated and the comment points at the run, whose summary holds the whole plan). It never applies,
never saves a plan file and never plans prod: prod is planned only inside the AWS prod pipeline after its manual approval (T-0096).

It runs with its own read-only roles, not with the CI roles:

| Role | Where | Trusted by | May |
|---|---|---|---|
| `zuz-github-plan` (`TF_PLAN_ROLE_ARN`, `envs/shared` output `plan_role_arn`) | club-shared | OIDC subject: `terraform-plan.yml` on a pull request only (T-0074; verified shape, 2026-12-13, "OIDC subject" above) | read staging's state object (`s3:GetObject`, the lock table's digest item, `kms:Decrypt` on the state key; no `PutObject`, no lock write), read the listed hosted zones, assume staging's `zuz-plan` and nothing else |
| `zuz-plan` | staging | `zuz-github-plan` only | `ReadOnlyAccess`, with an explicit deny on every action in it that returns data rather than configuration (secret and parameter values, object bodies, table items, log events, queue messages, image layers, code downloads, credentials; the list is in `envs/staging/main.tf`) |

`ssm:GetParameter*` stays allowed on `zuz-plan` for `/zuz/staging/deployed-image-tag` (the workflow plans with the tag staging runs,
so the plan shows no image diff) and for the `/zuz/staging/preview/` exports the root manages. The refresh still reads the pager
subscription's endpoint and the task definitions' environment, so a pull request could print those.

**Threat model.** A `pull_request` run executes the pull request's own copy of this workflow, so anyone who can push a branch can
make the job do anything `zuz-github-plan` and `zuz-plan` allow. The roles guard against mistakes, not against a hostile pull request;
their permissions are the main control, and they are not airtight: `zuz-plan` is `ReadOnlyAccess` minus a deny list, which narrows
what a pull request can read but cannot promise to cover every data-returning action AWS adds to the managed policy (re-diff it when
the policy version changes). Adding `pull_request` to the plan role's trust widens no other role. The non-prod CI role
(`zuz-github-ci`) still trusts pull request runs of `preview.yml` too (previews need it), so a pull request can already assume it by
editing that file. T-0074's subject scoping narrows each role to its own workflow file (the plan role to `terraform-plan.yml`, the CI role
to `preview.yml`), which stops another workflow from borrowing a role but not a pull request that edits the named file.

**Forks.** What keeps a fork's pull request away from these roles is the repository's fork pull request settings: keep "Send write
tokens to workflows from fork pull requests" off (and fork workflows on approval), so a fork's run gets no OIDC token and no write
token. The job's `if:` on the head repository only skips such runs tidily; it is not a control, because a pull request can edit it.

Inputs, all optional until you want the plan (without `TF_PLAN_ROLE_ARN`, `AWS_REGION`, `AWS_WORKLOAD_REGION` or `TERRAFORM_VARS_STAGING` the job ends
green with a `::warning::` and a comment saying no plan was made):

| Name | Kind | Value |
|---|---|---|
| `TF_PLAN_ROLE_ARN` | repository variable | `envs/shared` output `plan_role_arn` (never the CI role's ARN: the job refuses it) |
| `AWS_REGION` | repository variable | club-shared's region (the plan role is assumed and the state backend read there) |
| `AWS_WORKLOAD_REGION` | repository variable | staging's region (the `region` Terraform variable; eu-west-1 by default), where the deployed tag is read; required like `AWS_REGION` |
| `TERRAFORM_VARS_STAGING` | repository variable | the same HCL as the `staging` environment's `TERRAFORM_VARS` (`docs/setup/deploy.md`), including `account_id`; no secrets. Since T-1319 it must carry `preview_ecr_registry` (club-shared's source registry) and `ecr_registry` as the eu-west-1 replica host, like `TERRAFORM_VARS`, or the job's staging plan fails. A repository variable because the job deliberately has no `environment: staging` (that subject belongs to the read-write CI role) and so cannot read the environment's variables |
| `STAGING_PAGER_ENDPOINT` | repository secret (optional) | staging's `PAGER_ENDPOINT`; without it the plan uses a placeholder and the comment says so |

Roll-out (a person with AWS admin; the pull request applies nothing):

1. Merge the pull request. Until the variables exist, infra pull requests get the "no plan was made" comment.
2. **Apply `envs/shared`** (club-shared admin session). Expect one new role, `zuz-github-plan`, and its inline policy; nothing else changes.
3. **Apply `envs/staging`** (operator session that may assume `zuz-deploy`, or a deploy run). Expect one new role, `zuz-plan`, with the
   `ReadOnlyAccess` attachment and the deny policy. Its trust names `zuz-github-plan`, so step 2 must come first.
4. Set the inputs: `gh variable set TF_PLAN_ROLE_ARN --repo bitach-igp/zuzime --body "$(terraform output -raw plan_role_arn)"` (from
   `envs/shared`), `gh variable set AWS_REGION ...`, `gh variable set TERRAFORM_VARS_STAGING ... < staging.tfvars`, and optionally
   `gh secret set STAGING_PAGER_ENDPOINT ...`.
5. Push to any infra pull request: the comment shows the plan. If the refresh fails with AccessDenied on an action the deny list holds,
   that action is needed by the refresh: move it out of the deny list in its own reviewed pull request, saying why.

## Release images: only the release role pushes (T-0086)

Before T-0086 the release images were pushed by the non-prod role `zuz-github-ci`, which every pull-request preview job also assumes,
so a pull request could push an image under the tag of a main commit that had not been released yet, and `release.yml` would skip
that commit's build as "already in ECR". Now:

- **`zuz-github-release`** (`AWS_RELEASE_ROLE_ARN`) trusts exactly one subject, `release.yml` on `main` (`StringEquals`, no pull
  request, no environment). It may push to the release repositories `zuz/*`, read them back (the existing-tag check, the digest, the SBOM,
  the scan wait), log in to ECR, and read Inspector findings and coverage (the scan wait's `DescribeImageScanFindings` is answered by Inspector under enhanced scanning and needs `inspector2:ListCoverage` as well as the ECR action) and the registry's scan type; nothing else (no role to assume, no state, no
  DNS). `release.yml` assumes it; `AWS_CI_ROLE_ARN` no longer appears in that file.
- **`zuz-github-ci`** pushes only to the preview repositories `zuz-preview/*` (`preview.yml`) and only reads `zuz/*` (`deploy.yml`'s
  `verify` job). `ci_workflow_subjects` refuses `release.yml`. The Inspector and registry-scan reads moved to the release role.
- **The repositories enforce it too** (`modules/ecr-repositories`, T-0075): each release repository denies every principal but
  `zuz-github-release` the push, image deletion and tag-mutability change, and each preview repository every principal but
  `zuz-github-ci`; every repository denies `role/zuz-*` in club-shared the admin actions (policy, lifecycle, tag mutability, scan
  configuration, deletion). No CI role, the release role included, may change a repository; no `zuz-*` role may ever be granted a
  registry-level action (replication, pull-through cache rules, the registry policy), which no repository policy covers.
- **Pull.** Release images: staging's and prod's ECS task execution roles (`zuz-staging-*-execution`, `zuz-prod-*-execution`) and the
  prod pipeline's verify build (`zuz-prod-pipeline-verify`). Preview images: the preview stacks' execution roles in staging
  (`zuz-preview-*-execution`) only; prod can never pull a preview image. A role renamed outside these patterns can no longer pull.
  The verify build may also describe release images (`ecr:DescribeImages` alone, T-1282: Verify checks that all five images exist):
  a separate `Describe` statement on the release repositories names `zuz-prod-pipeline-verify` exactly, so the execution roles
  still only pull, and no preview repository may be described from another account.
- **Previews.** `preview.yml` pushes `zuz-preview/<app>:pr-<n>-<head sha>` and `infra/preview` runs `zuz-preview/api` and
  `zuz-preview/worker`. The preview repositories are `IMMUTABLE` too, so a rerun of the same commit finds its tags and skips those
  pushes (the "Which preview images are already in ECR?" step). Previews expire 14 days after push; release images are kept forever.
  The registry's enhanced-scanning filter (`zuz/*`) does not match `zuz-preview/*`, so previews get basic scanning only.
- **The lockout rule.** The identity that applies `envs/shared` must never be named `zuz-*` ("Apply `infra/terraform/envs/shared`"
  above); the plan fails if it is.

### Roll-out (owner, AWS admin; the pull request applies nothing)

**Precondition: `envs/shared` has never been applied.** This card replaces the inline `aws_ecr_repository.this` with `module.ecr` and
adds no `moved` blocks, because no AWS account exists yet. If `envs/shared` has been applied before, stop: the plan would destroy the
`zuz/*` repositories and recreate them (it fails on the images they hold, `force_delete = false`), and the state needs `moved` blocks
first, by a reviewed pull request.

1. Merge the pull request. Merging runs `release.yml` (the push changes more than docs). Its `resolve` job now requires
   `AWS_RELEASE_ROLE_ARN`: until step 3 every release run stops there with "Set the repository variables AWS_RELEASE_ROLE_ARN, …",
   before anything is built or pushed. That is the same step at which every release run stops today, while the AWS variables are unset.
   `deploy.yml` is unaffected (its `verify` job keeps `AWS_CI_ROLE_ARN` and read access to `zuz/*`); `preview.yml` keeps skipping while
   `AWS_CI_ROLE_ARN` is unset.
2. **Apply `envs/shared`** (club-shared administrator session, not a `zuz-*` role; the command in "One-time setup", step 3). Expect
   module.ecr's eight repositories, their policies and the three preview lifecycle policies, the role `zuz-github-release` and its
   policy, and `zuz-github-ci`'s policy without push on `zuz/*`. The outputs `ci_role_arn` and `release_role_arn` fail the plan if the
   roles created differ from the ARNs the repository policies admit.
3. **Set the repository variable**: `gh variable set AWS_RELEASE_ROLE_ARN --repo bitach-igp/zuzime --body "$(terraform output -raw release_role_arn)"`
   (from `envs/shared`). Set it after step 2: before it, the role does not exist and a release fails at "Assume the release role".
   Then turn on release on merge (T-1424): `gh variable set RELEASE_ON_MERGE --repo bitach-igp/zuzime --body true`. Until `RELEASE_ON_MERGE` is
   `true`, a push to main skips `release.yml` entirely (its `resolve` job is gated, every other job needs it), so merges do not burn billed jobs
   failing at the role; set it once the OIDC role works. A manual run (`gh workflow run release.yml`) is not gated.
4. Re-release any commit merged between steps 1 and 3: `gh workflow run release.yml --repo bitach-igp/zuzime --ref main -f ref=<sha>`.
5. **Post-apply check** (no AWS account exists to run it in CI, so the owner runs it once after step 3):
   - From a throwaway branch and pull request, add a step to `preview.yml`'s `deploy` job after "Log in to ECR" that tags any small
     image as `<registry>/zuz/api:sha-000000000000` and runs `docker push` for it. The push must fail with `denied` / `AccessDenied`
     (`zuz-github-ci` is not authorized to perform `ecr:InitiateLayerUpload`); in the same run the `zuz-preview/*` pushes succeed, and a
     re-run of the job reports "already in ECR (a rerun of this commit); skipping its push". Close the pull request and delete the branch.
   - The release role cannot push a preview: it is assumable only from `release.yml` on `main`, so check it with the IAM policy
     simulator rather than a branch:
     `aws iam simulate-principal-policy --policy-source-arn "$(terraform output -raw release_role_arn)" --action-names ecr:PutImage ecr:InitiateLayerUpload --resource-arns arn:aws:ecr:<region>:<shared id>:repository/zuz-preview/api --resource-policy "$(aws ecr get-repository-policy --repository-name zuz-preview/api --query policyText --output text)" --query 'EvaluationResults[].EvalDecision'`
     must print only `explicitDeny` or `implicitDeny` (a real `docker push` by the role would get `AccessDenied`); if the simulator
     refuses the resource policy, drop `--resource-policy`: the role's own policy must already deny. The same command against `zuz/api`
     (with that repository's policy) must print `allowed`.
   - `aws ecr get-repository-policy --repository-name zuz/api` shows `PushOnlyByNamedRoles` naming `zuz-github-release` alone and
     `NoPolicyChangeByZuzRoles` on `role/zuz-*`; for `zuz-preview/api`, `zuz-github-ci` alone.
   - The next release (a merge, or step 4) is green, and its summary shows each image "pushed".

Rollback: there is no plain revert once step 2 is applied. The release repositories carry `prevent_destroy` (a revert that removes
module.ecr fails the plan), and their policies admit only `zuz-github-release` as a pusher. If the release role is broken, fix it
forward by a reviewed pull request (the role, its policy, or `release_pusher_role_arns` in `envs/shared`); previews and deploys do not
depend on it.

### Scan wait permissions (T-1539)

After T-1531's trust fix, release run 49249211537 assumed `zuz-github-release` and pushed the images, then every image job failed at
"Wait for the ECR scan" (`aws ecr describe-image-scan-findings`):

```
An error occurred (AccessDeniedException) when calling the DescribeImageScanFindings operation: User: arn:aws:sts::<account-id>:assumed-role/zuz-github-release/release-api-49249211537 is not authorized to perform: inspector2:ListCoverage on resource: arn:aws:inspector2:us-east-1:<account-id>:/coverage/list because no identity-based policy allows the inspector2:ListCoverage action
```

- **Why ECR needs it.** With the registry on ENHANCED scanning, ECR answers `DescribeImageScanFindings` from Amazon Inspector and makes
  that Inspector call as the caller's principal (AWS forward access sessions: the release role's own identity policy is evaluated for the
  second call). The statement `InspectorReadScan` therefore holds two actions: `inspector2:ListCoverage` (the ECR call) and
  `inspector2:ListFindings` (the ECR call and the gate's own `aws inspector2 list-findings`).
- **Why `"*"` with no condition.** Both are List actions with no resource type, so IAM accepts only `"*"`. Global condition keys would
  be possible; none is added, matching the sibling statements.
- **Deliberately not granted:** `inspector2:Enable`, `Disable` and `ListAccountPermissions`. The admin who enables scanning (the
  `envs/shared` apply) needs them; this role does not. A different AccessDenied after the apply is a new card: copy the log line, do not
  widen by hand.

**T-1539's apply (owner, after merge; the card applies nothing).** Same CloudShell session and working directory as T-1531's step 5a
(`infra/terraform/envs/shared`, club-shared admin session, never a `zuz-*` role; `~/shared.tfvars` already holds `github_repository_subject`).
Target the one policy resource, never the module (`-target=module.oidc` would also plan the module's other pending changes, e.g. T-1534's,
which have their own roll-out):

```
terraform plan -var-file=$HOME/shared.tfvars -var-file=$HOME/shared-mail.tfvars.json -target=module.oidc.aws_iam_role_policy.release -out=release-inspector.tfplan
```

The address is `module.oidc.aws_iam_role_policy.release` (name `zuz-github-release-permissions`, attached to `aws_iam_role.release`).
Read the plan: one in-place update, the `policy` attribute only, whose diff adds `inspector2:ListCoverage` to the `InspectorReadFindings`
statement and renames its Sid to `InspectorReadScan` and nothing else. Then list the saved plan:

```
terraform show -json release-inspector.tfplan | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions|join("+")) \(.address)"'
```

Expected output, exactly one line:

```
update module.oidc.aws_iam_role_policy.release
```

Any other line, any `create`, `delete`, `delete+create` or `read` action, a different address, or two lines (a `-target` also plans the
target's dependencies; an address in `module.ecr` appearing means that module has drift or an unapplied change that is not this card's):
abort, apply nothing, and report the listing. Otherwise `terraform apply release-inspector.tfplan` (the saved plan, never a fresh one). A
`-target` run warns that the plan may be incomplete: expected.

Then re-run the failed build: `gh workflow run release.yml --repo bitach-igp/zuzime --ref main -f ref=<sha>`; each image job passes "Wait
for the ECR scan" (the log prints `scan status: COMPLETE`) and "Fail on critical findings that have a fix". IAM changes propagate in
seconds; if the first retry still shows the same AccessDenied, wait a minute and re-run once.

## The release record (T-0087)

Every successful release writes the digests its tag points to, once, to an SSM parameter in club-shared. Deploys read digests from it
(T-0088), never from a tag, so the image a tag named when it was released is the image that is deployed.

- **Name and format.** `/zuz/release/images/<tag>` (for example `/zuz/release/images/sha-0123456789ab`), a `String` parameter (no
  secret in it), Standard tier, in club-shared's region (`AWS_REGION`). Its value is one line of JSON with sorted keys (`jq -S -c`):
  `{"commit":"<40 hex>","images":{"admin":"sha256:<64 hex>","api":"…","console":"…","migrate":"…","worker":"…"},"tag":"sha-<12 hex>"}`.
- **When it is written.** By `release.yml`'s `record` job, after all five image jobs passed (pushed or skipped, scanned, no blocking
  finding). Each image job uploads its digest as the run artifact `digest-<app>`; the job checks that all five are there and each is
  `sha256:<64 hex>` before it assumes any role, then creates the parameter (`put-parameter` without `--overwrite`). A rerun that finds
  the same value writes nothing; a different value fails the run. The record is never overwritten or deleted by any workflow, and
  release images are kept forever (T-0075), so every record stays deployable.
- **The rerun rule.** On a tag already in ECR, the image job compares the image's revision label with the commit (above), and fails
  if the record already names another digest for that image.
- **Who may read and write it** (`infra/terraform/modules/oidc`):

  | Role | On `/zuz/release/images/*` |
  | --- | --- |
  | `zuz-github-release` (`release.yml` on `main`) | `ssm:GetParameter`, `ssm:PutParameter`; an explicit `Deny` of `PutParameter` with `ssm:Overwrite` = `true`, so it creates a record and can never change one |
  | `zuz-github-ci` (`deploy.yml`'s `verify`) | `ssm:GetParameter` only |
  | `zuz-github-ci-prod` (prod deploy, T-0078) | `ssm:GetParameter` only |
  | `zuz-github-plan`, `zuz-github-staging-deploy` | nothing |

  No CI role has a delete, label, tag or policy action on it, nor `ssm:*`. The parameters are Standard tier, which carries no
  resource policy, and club-shared is the organization's management account, where no SCP applies. So the remaining writers are
  club-shared's account administrators (and the break-glass role): out of scope here, as for the repositories' policies.
- **What it proves, and what it does not.** The revision label is set by whoever pushes, so it is not proof on its own. What keeps a
  pull request out is T-0086: only the release role may push to `zuz/*`. The label check catches an image under this tag from another
  commit (two commits sharing a 12-hex prefix, or a push by an administrator), and the record pins the digests the first successful
  run saw. Signing the images (cosign or Notation), so the label becomes proof, is a later card if the owner wants it.
- **Reading one.** `aws ssm get-parameter --name /zuz/release/images/<tag> --query Parameter.Value --output text | jq .`

### Roll-out (owner, AWS admin; the pull request applies nothing)

1. Merge the pull request. The workflow change and the grants ship together. While the AWS variables are unset, every release still
   stops at `resolve`'s variables check, as today.
2. Apply `envs/shared` (club-shared administrator session, not a `zuz-*` role), as in "One-time setup", step 3: the plan adds the
   `ReleaseRecordWrite` and `ReleaseRecordNeverOverwritten` statements to `zuz-github-release`'s policy and `ReleaseRecordRead` to
   `zuz-github-ci`'s and `zuz-github-ci-prod`'s. Nothing else changes.
3. **If `envs/shared` was already applied from an earlier commit and `AWS_RELEASE_ROLE_ARN` is set**, apply it again before the next
   release: until then the release role has no SSM grant, the `record` job fails with `AccessDenied` (the images are pushed and
   gated; only the record is missing) and a rerun of an existing tag fails reading the record. After the apply, use "Re-run failed
   jobs" on that run: the image jobs that passed are kept, and `record` writes the parameter.
4. Check: after the next release, `aws ssm get-parameter --name /zuz/release/images/<tag>` prints the five digests the run's summary
   shows; a second `gh workflow run release.yml --ref main -f ref=<same sha>` reports each image "a rerun of the same commit" and
   "already records these digests". `aws iam simulate-principal-policy --policy-source-arn "$(terraform output -raw release_role_arn)"
   --action-names ssm:PutParameter --resource-arns "arn:aws:ssm:<region>:<shared id>:parameter/zuz/release/images/sha-000000000000"
   --context-entries ContextKeyName=ssm:Overwrite,ContextKeyValues=true,ContextKeyType=string` must print `explicitDeny`.

## Draft pull requests and the public repository (T-1407)

Agents open DRAFT pull requests and CI skips them; the main session marks one ready (`ready_for_review` starts the full run) only after the reviewer approves.

The repository is public, so a fork can open a pull request. A fork PR runs the fork's own copy of `ci.yml`, which it can write as it likes, for example `runs-on: [self-hosted, linux, x64, zuz-serial]`. Nothing in this repository's workflow files can stop that. The control is that no self-hosted runner can be reached from this public repo. Owner steps:

1. Settings > Actions > Runners, at the repository and at the organization: find the T-1203 runner (`zuz-serial`).
2. Either remove it (deregister), or restrict its runner group: organization Settings > Actions > Runner groups > the group > untick "Allow public repositories" (and keep the group to selected repositories that are private).
3. Settings > Actions > General > "Fork pull request workflows from outside collaborators" > "Require approval for all outside collaborators", so a fork PR waits for a maintainer.
4. Secret scanning and push protection on.

Secondary, and only a convenience: leave the repository variable `CI_RUNS_ON` unset, so this repository's own jobs use free hosted runners. It does not protect against a fork, because the fork's workflow does not read it.

Fork PRs can read `vars.*`. Repository variables such as AWS account ids and role ARNs are therefore effectively public. Never put a secret in a variable; secrets go in Actions secrets, and the workflows that read them (`terraform-plan.yml`, `preview.yml`) guard on the head repository being this one. `ci.yml` reads no secret, assumes no role and grants no `id-token: write`, and a test holds that.

## Release a commit

Merging to `main` releases the merged commit on its own (T-0095); start it by hand only to rebuild an older commit or retry a failed run.
The release role (`AWS_RELEASE_ROLE_ARN`, `zuz-github-release`) trusts `release.yml` only as a job without an environment on `main` (`infra/terraform/modules/oidc`, T-0074, T-0086). Start the workflow from `main`
and pass the commit to build as `ref`. The workflow refuses a commit that is not on `main`.

```sh
gh workflow run release.yml --repo bitach-igp/zuzime --ref main -f ref=<commit sha or tag>
```

In the Actions tab, this is release → Run workflow, with "Use workflow from" set to `main`. The run's
summary prints the tag (and an older `terraform apply -var image_tag=…` line: deploy with `deploy.yml` and that `image_tag` instead, `docs/setup/deploy.md`).
The `tag to deploy` job also exposes it as its job output `tag`, and the five digests recorded for it (T-0087) as its job output
`digests` (the record's JSON, below), and prints them in the summary.

The run needs GitHub Actions minutes. While the account's minutes are used up, every job fails at once,
with no runner and no log.

## The preview db-tool runs the migrate image (T-1558)

Staging's preview db-tool task (`infra/preview/scripts/preview-db.sh`, psql with the database's master secret) runs in private subnets
that cannot reach public ECR, so its image has to be in private ECR. T-1546 and T-1555 mirrored the official Postgres image for it
(`zuz/postgres-tool`, a `tool-images` job in this workflow). That mirror is gone: every official Debian Postgres image ships a `gosu`
binary built with a Go standard library that has CVE-2026-39821, the Inspector gate blocks it as critical with a fix, and no newer
image fixes it (owner decision).

- **The image.** `envs/staging/preview.tf` runs `<ecr_registry>/zuz/migrate@<digest>`, the same expression as the migrate task
  (`var.image_digests["migrate"]`). `tools/migrate/Dockerfile` installs `postgresql-client`, has no ENTRYPOINT and sets `HOME=/tmp`, and
  the image passes the same gate as the other app images in the `image` job. Nothing else about the task changed (command override of
  `preview-db.sh`, read-only root, the same security group and its S3 rule).
- **It follows the releases.** The migrate digest changes with every release, so each staging deploy registers a new revision of the
  db-tool task definition. The preview stacks read the task definition by family, so they are unaffected. A staging plan after the
  merge shows the db-tool task definition replaced (new image digest) and nothing else; a release plan shows the same one line on top
  of the services.
- **The deploy's migrate-only plan does not include it.** `deploy.yml` plans `-target=module.migrate` first and refuses any change
  outside the module. The db-tool task definition depends on the variables, not on `module.migrate`, and `module.migrate` does not reach
  it (`tools/db-tool-image.test.mjs` walks the dependencies of both), so a new digest changes it in the second, whole-root plan only.
- **The old repository.** `zuz/postgres-tool` still exists in `envs/shared` (in the default of `ecr_repositories`, both regions) and is
  unused. Removing it from that list is a later apply of the shared stack by its owner; nothing here depends on it, and the card
  (T-1558) leaves `envs/shared` and `.github/security/image-scan-ignore.json` untouched.

## The preview database is not re-migrated on every deploy (T-1566)

`infra/preview`'s `null_resource.migrate` (T-1556) runs staging's migrate task against `preview_app` and `preview_<n>`. It used to re-run on every
api/worker image tag (about 5 minutes per standing deploy). It now re-runs only when its outcome could differ: first apply, a new or replaced
database, a different database name, a change under `db/` or in `tools/migrate/Dockerfile` (hashed by Terraform from the checkout), or a change
of the task's wiring. The migrate image's digest is not used: it changes on every release (each image carries its commit as a label). The
consequence for a release that adds a migration: the standing preview is migrated by the release that was current at the push. Since T-1583 the
release closes that itself: once it has deployed to staging, release.yml's `remigrate-preview` job dispatches `preview-app` on `main` with
`remigrate=true` when `db/` or `tools/migrate/Dockerfile` changed since the tag staging ran before (job permissions `actions: write` and
`contents: read` only, no AWS; it fails open; `docs/setup/deploy.md`, "The release chain") and follows that run. It can be superseded: `preview-app` keeps one pending run, and a push to
`main` that arrives while another run is in progress cancels the pending dispatched run for one that does not remigrate; the job warns when it sees
that (or a failed run, or an outcome it could not see). The automatic run is the normal path; run `preview-app` by hand with `remigrate` ticked
only if the automatic run did not happen, was superseded or failed (the release run's warning says so). Details and log lines:
`infra/preview/README.md`, "How the database is migrated".

## Scan exceptions

`.github/security/image-scan-ignore.json` is the only sanctioned way past the scan gate. (Findings an Inspector suppression rule hides still count against the gate, and the gate refuses to run unless the registry is on enhanced scanning.) The gate looks at CRITICAL findings whose fix is available in full (YES) or in part (PARTIAL). It is reviewed like code: one pull
request, one owner who signs it.

```json
{
  "entries": [
    {
      "id": "CVE-2026-12345",
      "image": "zuz/api",
      "reason": "Why it cannot be exploited here, and the card that removes it.",
      "owner": "@github-handle-of-the-person-who-accepts-the-risk",
      "signedOn": "2026-11-10",
      "expires": "2026-12-10"
    }
  ]
}
```

- `id` is a `CVE-YYYY-NNNN…` or `GHSA-xxxx-xxxx-xxxx` id (GHSA in its own lower case); `image` is one of `zuz/api`, `zuz/worker`, `zuz/admin`, `zuz/console`, `zuz/migrate` or `*`. A typo fails the release.
- `expires` is at most 30 days after `signedOn`, and `signedOn` is not in the future. An entry is in force through its
  `expires` day (UTC). To extend one, sign a new entry with a new reason; there is no renewal in place.
- An expired entry excuses nothing: the finding blocks the release again. A malformed entry, or one that lasts
  more than 30 days, fails every release, even once expired, so delete lapsed entries.
- The list is checked first thing in every image job, before anything is built, by `tools/release/check-findings.mjs`
  (`node tools/release/check-findings.mjs --ignore .github/security/image-scan-ignore.json` checks it on your machine).

## Updating the pinned base image

The digest in the five Dockerfiles is the multi-architecture index digest of `node:22.24.0-bookworm-slim`. To move to a new
tag, resolve its digest (`docker buildx imagetools inspect node:<tag> --format '{{.Manifest.Digest}}'`) and change all five
`FROM` lines in one commit; the Dockerfile test fails if one is missed.

### The Atlas pin of the migrate image (T-1550)

`zuz/migrate` carries one Go program, `/usr/local/bin/atlas`, copied from `arigaio/atlas:<version>` (`ARG ATLAS_IMAGE` in
`tools/migrate/Dockerfile`). Run 49388678269 blocked it on `github.com/andybalholm/brotli` (CVE-2026-111497, fixed in 1.2.7): the
SBOM lists brotli v1.2.0 at that path, and `go version -m` of Ariga's release binaries shows v1.2.0 in Atlas 1.3.8, 1.3.9 and
1.3.10 and v1.2.7 from 1.4.0 on. The pin is 1.4.4 (the newest tag on 2026-12-14, built with Go 1.26.11; 1.3.8 was Go 1.26.10). The
image is taken by the OCI index digest of the 1.4.4 tag (`arigaio/atlas:1.4.4@sha256:8c75685f...`, from Docker Hub's
`Docker-Content-Digest` of the tag; the amd64 manifest's `/atlas` is byte-identical to Ariga's `atlas-linux-amd64-v1.4.4`, SHA-256
`c002b9e1...`, which is also what `release.ariga.io` publishes in `.sha256` and what `ci.yml` pins), and a `RUN ... sha256sum -c -`
after the `COPY --from=atlas` fails the build if the binary is anything else. `release.test.mjs` holds the Dockerfile's checksum
equal to `ATLAS_SHA256` in `ci.yml`. To move Atlas again follow `db/README.md` (Dockerfile `ARG` and checksum line,
`ATLAS_IMAGE` in `db/migrate.mjs`, `ATLAS_VERSION` and `ATLAS_SHA256` in `ci.yml`, together) and read the SBOM's Go modules
first: the same binary is what the gate scans.

### Why the base is 22.24.0 (T-1542)

The first real release build failed the critical-CVE gate on `node:22.22.0-bookworm-slim`: node (fixed in 22.23.0 and 22.23.4),
the OpenSSL that node bundles, Debian's `libgnutls30` (fixed in 3.7.9-2+deb12u7) and `perl-base` (5.36.0-7+deb12u4). The
tag `22.24.0-bookworm-slim` (index `sha256:bb1bfa8e...`, resolved from the Docker Hub registry on 2026-12-14) carries the Debian and node fixes: its Debian
layer has deb12u7 and deb12u4 and node is 22.24.0 (its bundled OpenSSL was not read from the image; the next release gate confirms the OpenSSL findings are gone), so no `apt-get upgrade` layer is added (it would make the image depend on
the day it was built; the digest pin keeps a build reproducible). When the gate blocks again, bump the tag as above rather than
patching in the Dockerfile.

`cross-spawn` older than 7.1.0 was not in the lockfile (an override forces `^7.1.0`, locked at 7.1.2). It came from two copies
the lockfile cannot reach: the npm that the base image bundles (`/usr/local/lib/node_modules/npm`, cross-spawn 7.0.6) and Next's
vendored `next/dist/compiled/cross-spawn` in the console and admin standalone output (the same file in Next 16.4.5 and
16.5.1). The app runtimes delete npm. Next's copy is **replaced, not deleted** (T-1547): the admin and console build stages
overwrite its directory with `tools/release/removed-cross-spawn`, a package named `zuz-removed-cross-spawn` (version 0.0.0, so
it does not claim to be cross-spawn at any version, and the scanner is not fooled, only given nothing vulnerable to find) whose
exported function throws a clear error if anything ever calls it. The migrate image deletes npm too (T-1548): it was first left out on the assumption that it passed the gate, and release run 49372803458 blocked `zuz/migrate` on the same cross-spawn 7.0.6.

T-1542 deleted the directory on the premise that only Next's CLI commands (`next upgrade`, `next info`) require it and the
server never does. That was wrong: the standalone `server.js` runs `require('next/dist/server/lib/start-server')`, which
loads `next/dist/lib/install-dependencies` and `next/dist/lib/helpers/install.js`, and that file requires
`next/dist/compiled/cross-spawn` as soon as it loads. In staging (2026-12-14) the console and admin containers exited 1 at
start with `Error: Cannot find module 'next/dist/compiled/cross-spawn'`. api, worker and jit have no Next and were not affected.

The build now fails in three places, each with a loud exit: before the replacement if the vendored path is missing (a Next
release moved or renamed it: look again at what the scanner reports), during it if any replaced directory is not exactly the two
placeholder files (an original file survived, or the copy failed), and after it if node cannot `require` `next`,
`next/dist/server/lib/start-server`, `next/dist/lib/install-dependencies` and `next/dist/compiled/cross-spawn` from
`apps/<app>/.next/standalone/apps/<app>` (the same resolution `server.js` uses through the pnpm layout). When bumping Next,
the guard is what to read first: if it fails, the new release requires something else the removal broke. If a future Next
calls cross-spawn on the server path (not only on its CLI), the placeholder throws and the container fails loudly instead of
running without it; the answer then is a Next version whose vendored copy is 7.1.0 or later, not a fake version number.

### The third cross-spawn: pnpm's own copy (T-1549)

The gate's log line names the package and the fix, not the file. The SBOM of the run (artifact `sbom-api`, `sbom-worker`;
`syft:location:0:path` of the component) does: the api and worker images carried a `cross-spawn` 7.0.6 at
`/root/.cache/node/corepack/v1/pnpm/10.28.0/dist/node_modules/cross-spawn`, the pnpm that `corepack prepare` downloads into
root's cache (pnpm bundles its own copy; the lockfile never sees it). The same image digests passed the gate on the first run of
main e9a696ec and failed on its re-run (49388678269): the image did not change, the scanner's data did. The pnpm download is only
needed for the install, so in both Dockerfiles `corepack prepare`, the install and `corepack disable && rm -rf
/root/.cache/node/corepack` are **one `RUN`** (as root, before `USER node`; `COPY` of the sources comes first). One instruction
matters: a file deleted by a later `RUN` stays in the layer that wrote it under a whiteout, so with `corepack prepare` in a `RUN`
of its own the pnpm download would still sit in a layer of the pushed image. Now it is created and deleted inside one layer. admin and console build with pnpm in a build stage that the runtime stage does not copy, so they
never carried it. pnpm 10.34.10 bundles cross-spawn 7.1.2, so moving `packageManager` up is the other way out; it changes the
lockfile tool for every CI job and was not needed for this.

## Check it worked

```sh
for app in api worker admin console migrate; do
  aws ecr describe-images --registry-id <shared id> --repository-name "zuz/${app}" \
    --image-ids imageTag=sha-<12 characters> --query 'imageDetails[0].imagePushedAt' --output text
done
```

Each line prints a push time. A referrer exists too: `oras discover --artifact-type application/vnd.cyclonedx+json <registry>/zuz/api@<digest>`
lists the SBOM, and the finished run has `sbom-api` and the other artifacts. Run the workflow again for the same commit: each image's job reports
"already there, skipped", and the run is green.

## Known limitations of the console on the public ALB (T-0047)

The console is not deployed yet, so nothing regresses today. One still needs an owner's follow-up card before a console is used in production:

- **Client address (T-0069, fixed).** The console calls the IL API at `api-il-internal.<domain>`, which resolves to a new internal ALB (`module.internal_alb`, private subnets, VPC-only) that forwards that one host to the same IL API service. The hop no longer leaves through the NAT gateway or crosses the public ALB. The console forwards the staff member's address as the only `x-forwarded-for` entry; the internal ALB appends the console task's private address; the API's `clientIp` skips one trailing private entry and records the one before it (a direct client still gets the last public entry, and a private address is never recorded). The WAF on the internal ALB has its own per-IP limit (100000 per 5 minutes, per console task address; tune `rate_limit_per_5_minutes`). The internal ALB admits only the console's task security group (`allowed_security_group_ids`), not the VPC CIDR: the API trusts the address a sender forwards, and Client VPN users sit inside the VPC. **Owner apply note:** apply Terraform in staging, then prod, before the console image is deployed (the console's `CONSOLE_API_URL` changes with it; the console is not deployed yet, so nothing regresses). Apply creates the internal ALB, its listener rule, a task security-group rule and the `api-il-internal` record; the first apply of an ALB takes a few minutes. After it, from a console task (or `aws ecs execute-command`) `curl https://api-il-internal.<domain>/v1/status` answers 200, and the same host from the internet does not resolve to a public address. Deploy the API image with the new `clientIp` before or with the console: an older API would record the console task's address.
- **Body size (T-0068, fixed).** The ALB's WAF rule `SizeRestrictions_BODY` blocks bodies over 8 KB; the console's roster import sends up to 900 KB. `modules/alb`'s `large_body_routes` (a list since T-1500: the admin console's legal-text proposal is the second entry on both ALBs) counts that one rule and a second rule (the `body-size-outside-exempt-host`, `-path` and `-method` rules) blocks it everywhere except `POST /v1/institutions/{id}/rosters` on the IL API host, on the public ALB, and (T-0069) on the internal host on the internal ALB, which the console now calls. After the next apply, check a 900 KB import in staging (200) and an oversized body on any other route (403).
