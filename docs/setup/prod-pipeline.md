# Prod release pipeline: owner setup (T-0081, T-0085)

Production's human gate is an AWS CodePipeline in the prod account (T-0096), not GitHub. This page covers its base,
`infra/terraform/envs/prod-pipeline` with `modules/prod-pipeline-base`: the artifact store and its key, the two deploy parameters, the
GitHub read token and the named approvers. The pipeline's roles (T-0084), the guard on other principals (T-0085) and the pipeline itself
(T-0096) are added to the same root by their cards and documented here when they land.

CodePipeline has no resource policy, so everything around it that can carry one does:

| Resource | Who may | Everyone else |
|---|---|---|
| Artifact bucket `zuz-prod-pipeline-artifacts-<account id>` | the pipeline service role and the two build roles (`zuz-prod-pipeline`, `-verify`, `-deploy`) may write and delete objects | denied `s3:PutObject`, `s3:DeleteObject*`, `s3:PutBucketPolicy`, `s3:DeleteBucketPolicy`, `s3:PutBucketVersioning`, `s3:PutLifecycleConfiguration`; non-TLS requests denied to all |
| Its KMS key `alias/zuz-prod-pipeline-artifacts` (rotating) | the same three roles may `kms:Decrypt` and `kms:GenerateDataKey`; the account root administers it with actions listed one by one (no wildcard, no `kms:CreateGrant`, nothing cryptographic) | no statement grants anyone else cryptographic use; see "What this does not stop" |
| Secret `zuz/prod/pipeline/github-read-token` | the verify build role may read it; `secret_admin_principal_arns` may put it | denied `GetSecretValue`; denied `PutSecretValue` and `UpdateSecret` (which can set a value too) |
| Parameters `/zuz/prod/pipeline/terraform-vars` (String), `/zuz/prod/pipeline/pager-endpoint` (SecureString) | the deploy build role reads them (T-0084) | the owner puts the values; Terraform writes only a placeholder and ignores the value afterwards |
| Approve action `<pipeline>/Approve/Approve` | the approver group or permission set (`approvers` output) | nobody else holds `codepipeline:PutApprovalResult` (T-0084, T-0085) |

The roles are matched by `aws:PrincipalArn` on ARNs composed from their names, so this root applies before T-0084 creates them. The
composed ARNs are `arn:<partition>:iam::<account>:role/<name>`, with no path: T-0084 must create the roles with the default path `/`, or
the bucket, key and secret would admit none of them.

### What this does not stop

These policies are not a wall against an account administrator; they narrow who can act, and T-0085's guard and T-0083's audit cover
the rest:

- **Key policy.** `kms:PutKeyPolicy` stays with the account root, because a key must stay recoverable. So an administrator with IAM
  rights to it can rewrite the key policy and then grant itself `Decrypt`. T-0085's guard denies `kms:PutKeyPolicy`,
  `ScheduleKeyDeletion` and `DisableKey` on this key to the principals it is attached to; T-0083's audit lists who could still do it.
- **Secret resource policy.** `secretsmanager:PutResourcePolicy` and `DeleteResourcePolicy` are not denied here (denying them to all but
  a list would let a wrong list lock the policy for good); an administrator could loosen the policy and then read or set the token.
  T-0085's guard denies them, with `PutSecretValue` and `DeleteSecret`, to the principals it is attached to.
- **Bucket.** S3 always lets the account's root user put or delete a bucket policy, whatever the policy says.

## Apply

Before the first apply, the owner creates the GitHub connection whose ARN goes in `codeconnections_connection_arn` (prod has none
yet; a new one carries the `codeconnections` ARN prefix): in the prod account, eu-west-1, CodePipeline → Settings → Connections →
Create connection (GitHub). It stays PENDING until "Update pending connection" installs the AWS Connector for GitHub app; install it
on the organisation with "Only select repositories" set to this repository, a second layer under T-1328's `FullRepositoryId`
condition. The repository id is compared case-sensitively, so `github_repository` must match GitHub's `owner/repo` exactly.

This root is applied by the owner by hand, with administrator credentials in the prod account; never by the pipeline (its roles cannot
write `envs/prod-pipeline.tfstate`, so a deploy cannot change its own gate).

```sh
cd infra/terraform/envs/prod-pipeline
terraform init -backend-config=backend.hcl
terraform apply \
  -var prod_account_id=<prod account id> -var region=<prod region> \
  -var shared_account_id=<club-shared account id> -var shared_region=<club-shared region> \
  -var codeconnections_connection_arn=<the completed GitHub connection> \
  -var 'secret_admin_principal_arns=["<your administrator role ARN or pattern>"]' \
  -var approver_iam_group_name=zuz-prod-approvers      # or: -var approver_permission_set_name=<permission set>
```


`region` is the pipeline's own region (prod's records and the image replica live there); `shared_region` (T-1310) is club-shared's, where
its source registry and release record are (`envs/shared`'s region). It is required and has no default, because the two differ and the
pipeline must never fall back from one to the other: a missing or wrong value fails Verify or the record check, not silently a deploy.

Set exactly one of `approver_iam_group_name` and `approver_permission_set_name`; the plan fails otherwise. For an Identity Center
administrator, `secret_admin_principal_arns` takes the role's ARN with its path, for example
`arn:aws:iam::<account id>:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_AdministratorAccess_*` (a pattern is allowed).

Changing the bucket later: `s3:PutBucketPolicy`, `DeleteBucketPolicy`, `PutBucketVersioning` and `PutLifecycleConfiguration` are denied
to every principal but the pipeline roles, administrators included, so an apply that changes any of them fails with AccessDenied. To
change one, sign in as the account's root user (S3 always lets it put or delete a bucket policy), delete the bucket policy
(`aws s3api delete-bucket-policy --bucket <bucket>`), then apply as the administrator: the apply puts the policy back last.
The same applies to `terraform destroy` and to anything that replaces the bucket policy. If the AWS Organization has removed
member-account root credentials, the root step is done with `sts:AssumeRoot` and the `S3UnlockBucketPolicy` task policy.
Whoever applies must also be in `secret_admin_principal_arns`: any change to the secret (description, key) is an `UpdateSecret`,
which the secret's policy denies to everyone else.

## Owner actions

1. **Approvers.** Before the first apply, create the approver IAM group (e.g. `zuz-prod-approvers`) or the Identity Center permission set
   whose name you pass. Add the approvers: people, never roles or machine users. Prefer at least one approver who does not also hold
   administrator rights in this account: an administrator can bypass any gate, so an approver without them is the one whose approval
   means something on its own.
   - IAM group: the apply attaches the approver policy (`zuz-prod-pipeline-approve`) to it.
   - Permission set: nothing is attached by Terraform. Copy `terraform output -raw approver_policy_json` into the permission set's inline
     policy and assign it to the approvers for this account. Re-paste it whenever the output changes.
2. **GitHub read token.** Create a fine-grained personal access token (or one owned by a dedicated machine account) for this repository
   only, with read-only access to **Contents**, **Pull requests** and **Commit statuses**, and nothing else. Put it in the secret, as one
   of the `secret_admin_principal_arns`:
   ```sh
   aws secretsmanager put-secret-value --secret-id zuz/prod/pipeline/github-read-token --secret-string '<token>'
   ```
   Note the token's expiry and rotate it the same way before it lapses; the verify build fails without it.
3. **Parameters.** Put prod's real values in the two parameters (they move here from the GitHub environment `prod`):
   ```sh
   aws ssm put-parameter --overwrite --name /zuz/prod/pipeline/terraform-vars --type String --value '<prod TERRAFORM_VARS>'
   aws ssm put-parameter --overwrite --name /zuz/prod/pipeline/pager-endpoint --type SecureString --value 'https://<pager integration URL>'
   ```
   Terraform never reads them back or overwrites them (`ignore_changes = [value]`), so the values stay out of its state.

## The GitHub side: the handoff (T-0079)

`release.yml` deploys and smokes every release on staging (`deploy-staging`, `docs/setup/deploy.md`, "The release chain"), then its `handoff`
job proposes that commit to this pipeline. It has no environment and holds only `contents: read` and `id-token: write`: it assumes the
handoff role, chains to the pipeline's starter role, starts one execution at the release commit and reads its status. The pipeline does the
rest (verify, soak, approval, deploy). Three repository variables turn it on; with any unset the job ends green with a `::warning::` and
says no prod release was proposed:

| Variable | Value |
|---|---|
| `AWS_PROD_HANDOFF_ROLE_ARN` | `envs/shared` output `prod_handoff_role_arn` (T-0078) |
| `AWS_PROD_PIPELINE_STARTER_ROLE_ARN` | this root's output `starter_role_arn` (T-0084) |
| `PROD_PIPELINE_NAME` | this root's output `pipeline_name` (T-1303; `pipeline_arn` is the matching ARN) |

`AWS_REGION` (already a repository variable) names the region the starter and the pipeline are called in.

**Retirement of the GitHub environment `prod`.** No workflow declares it any more (`deploy.yml` is staging only, `deploy-web.yml` lost its
`prod` option). After the first `release.yml` run on `main` that includes this change is green, delete the environment `prod` in GitHub
(Settings, Environments), with its variable `TERRAFORM_VARS` and secret `PAGER_ENDPOINT` (they live in the SSM parameters above), and delete
the repository variables `AWS_CI_ROLE_PROD_ARN` and `AWS_PROD_ACCOUNT_ID`. Prod's deploy body is T-1302's; the prod site publish (`deploy-web.yml`) is paused until it moves into the pipeline.

## The guard on other principals (T-0085)

The prod account also holds unrelated legacy workloads, and CodePipeline has no resource policy. A legacy role, user or group with
broad `codepipeline:*`, `codebuild:*`, `iam:PassRole` or administrator rights could approve a release, edit the pipeline, start a build
as the deploy role or change what the pipeline reads. `modules/prod-pipeline-base` therefore creates `zuz-prod-pipeline-guard`, a managed
policy of `Deny` statements only (an explicit deny wins over any allow), and attaches it to every name in `guarded_role_names`,
`guarded_user_names` and `guarded_group_names` (inputs of `envs/prod-pipeline`, default empty: the guard exists but is attached nowhere).

| Statement | Denies | On |
|---|---|---|
| `PipelineControl` | `PutApprovalResult`, `UpdatePipeline`, `DeletePipeline`, `Start`/`StopPipelineExecution`, `RetryStageExecution`, `OverrideStageCondition`, `Disable`/`EnableStageTransition`, `RollbackStage`, `PutActionRevision` | the pipeline, its stages and actions |
| `BuildProjects` | `UpdateProject`, `DeleteProject`, `StartBuild`, `StartBuildBatch`, `RetryBuild`, `RetryBuildBatch`, `StopBuild`, `StopBuildBatch`, `CreateWebhook`, `UpdateWebhook`, `PutResourcePolicy` | the two projects |
| `PipelineRoles` | `PassRole` and every role write (trust, inline and attached policies, boundary, tags, delete) | `role/zuz-prod-pipeline*` and the four roles by name |
| `GuardAndApproverPolicyDetach` | `Detach{Role,User,Group}Policy` where `iam:PolicyARN` is the guard or the approver policy | any principal (IAM authorizes a detach on the principal, so the policy is matched by condition) |
| `GuardAndApproverPolicyVersions` | `CreatePolicyVersion`, `DeletePolicy`, `SetDefaultPolicyVersion` | the guard and the approver policy |
| `ApproverGroupMembership` | `AddUserToGroup`, `RemoveUserFromGroup` | the approver group (IAM group approvers only) |
| `PipelineParameters`, `DeployedRecord` | `PutParameter`, `DeleteParameter`, `DeleteParameters`, `LabelParameterVersion` | the two pipeline parameters; `/zuz/prod/deployed-*` |
| `ArtifactBucket` | bucket policy, object writes and deletes, versioning, lifecycle | the artifact bucket |
| `ArtifactKey`, `ArtifactKeyAlias` | `PutKeyPolicy`, `ScheduleKeyDeletion`, `DisableKey`; `DeleteAlias`, `UpdateAlias` | the artifact key; its alias |
| `GitHubTokenSecret` | `PutSecretValue`, `UpdateSecret`, `Put`/`DeleteResourcePolicy`, `DeleteSecret` | the GitHub read-token secret |
| `ExemptRoles` | `sts:AssumeRole`, `PassRole` and every role write (trust, inline and attached policies, boundary, update, delete, tags) | `zuz-deploy`, `OrganizationAccountAccessRole`, `zuz-break-glass` and the roles in `secret_admin_principal_arns` |
| `ApproverAndAdminUserCredentials` | `Create`/`UpdateAccessKey`, `Create`/`UpdateLoginProfile`, `Enable`/`Deactivate`/`ResyncMFADevice`, `PutUserPolicy`, `AttachUserPolicy`, `CreateServiceSpecificCredential`, `UploadSSHPublicKey` | each approver group member (read from the group at every plan) and the users in `secret_admin_principal_arns` |
| `SourceConnection` | `UpdateConnectionInstallation`, `DeleteConnection` (both the `codeconnections` and `codestar-connections` prefixes) | the connection |

Nothing here denies a read, and nothing names a resource outside the pipeline's own, so a legacy workload keeps everything else it does.
`envs/prod-pipeline` checks the guard against this list a second time (the `guard_policy_arn` output's preconditions) and fails the plan
if an action or resource is missing, a statement is anything but `Deny`, or the detach statement loses its condition.

**Never guarded.** The module refuses (the plan fails) to attach the guard to:

- the pipeline's own roles (`zuz-prod-pipeline*` and the four role names): the service role must pass the build roles and start builds;
- prod's deploy role `zuz-deploy`: it writes `/zuz/prod/deployed-*`, so it carries its own inline copy, below;
- the administration paths: `OrganizationAccountAccessRole`, `zuz-break-glass` (`admin_role_names`) and every role or user that
  `secret_admin_principal_arns` names (whoever applies this root): a guarded administrator could no longer detach the guard, and only
  the account's root user could undo it;
- the approvers: the approver group and, when users are guarded, each of its members (read with `iam:GetGroup` at plan time);
- Identity Center (`AWSReservedSSO_*`) and service-linked (`AWSServiceRoleFor*`) roles, which IAM does not let you attach to.

**The exempt principals cannot be taken over by a guarded one.** Being exempt would be a way around the guard: a guarded legacy
administrator could rewrite `zuz-break-glass`'s trust (dropping its session-name or principal conditions), assume it and detach the guard, or mint an access key
for an approver and approve a release. `ExemptRoles` and `ApproverAndAdminUserCredentials` deny that. Their legitimate users are not
affected, because none is a guarded principal: `zuz-deploy` is assumed from club-shared's `zuz-github-ci-prod`, `zuz-break-glass` from
club-shared's Identity Center roles (`break_glass_principal_arns`, MFA enforced by Identity Center itself: see "The break-glass trust"), `OrganizationAccountAccessRole` from
the management account, and the Identity Center administrators sign in through SAML. The guard is attached only to principals of this
account. `zuz-break-glass` never trusts a principal of this account: the plan refuses one (see "The break-glass trust"), so the guard
never costs break-glass its users.
The approver list is read when the root is planned, so **re-apply after adding an approver**; each one adds about 50 characters, and the
plan fails if the guard passes the 6,144 characters of a managed policy (about eleven approvers more than one, with 574 characters of headroom at one approver after T-1300; past that, move the
approvers to a permission set).

**Attaching it.** Run T-0083's audit (`tools/release/pipeline/audit-iam.sh`), paste its `guarded_*` lines into the apply, and apply:

```sh
terraform apply ... -var 'guarded_role_names=["legacy-ci"]' -var 'guarded_user_names=["old-deployer"]' -var 'guarded_group_names=["Admins"]'
```

- A role can carry 10 managed policies by default; one that already has 10 fails the apply. Raise the quota, or merge two of its policies.
- A principal another tool manages (CloudFormation, another Terraform state) may have the attachment removed by that tool: attach the
  guard there instead (its ARN is the `guard_policy_arn` output). T-0083's audit reports a guard that went missing.
- An Identity Center permission set that the audit lists: add the guard's document (`terraform output -raw guard_policy_json`) to the
  permission set as an inline policy, unless it is the approvers' or your administrators' permission set.

**`zuz-deploy` in envs/prod.** The deploy build reaches prod's `zuz-deploy` (through `zuz-github-ci-prod`), which holds
`PowerUserAccess` and IAM on `zuz-*` roles. It carries the same statements inline (`zuz-prod-pipeline-guard`), without
`DeployedRecord`, so a reviewed `envs/prod` change cannot rewrite the gate it passed through. Since `envs/prod` cannot know the key and
secret ids, its copy matches the key by its alias (which `ArtifactKeyAlias` holds in place), the secret by its name, and any connection
in the account. It also denies `zuz-deploy` assuming `zuz-break-glass` or `OrganizationAccountAccessRole` (`AdministrationRoles`). `deploy_pipeline_guard` is in `guard.sh`'s guarded set, so
changing it is an operator's hand apply of `envs/prod` (see "Applying `envs/prod` by hand"), not something a pipeline deploy does.

**What `zuz-deploy` can and cannot do to itself (T-1326, T-1314).** Its `ManageZuzRoles` statement lets it create, trust and attach
policies to any `zuz-*` role. T-1326 adds Deny statements to its `zuz-iam-scope` policy, so `zuz-deploy` can no longer change, pass or
assume itself or `zuz-break-glass` (trust, inline and attached policies, boundary, tags, delete), nor attach `AdministratorAccess`,
`IAMFullAccess` or `PowerUserAccess` to any `zuz-*` role. Those two roles now change only by an operator applying `envs/prod` by hand.
That is not yet a full self-deny: until T-1314 is applied, `zuz-deploy` can still write an inline `"Action": "*"` policy on another
`zuz-*` role, create a new unguarded `zuz-*` role, and then retrust or assume it. T-1314's `zuz-prod-boundary` on every role `envs/prod`
creates, with `DenyUnboundedRoles`, closes that retrust and assume route. **T-1326 and T-1314 must both be applied by an operator before the
first prod pipeline deploy.** T-1314 (the boundary denies IAM writes, passing or assuming the two guarded roles and the break-glass alarm changes) and T-1401 (it becomes an allow-list of services, with the pipeline's data, the legacy and send fences and the Project tag on KMS) are built, but until they are applied the first prod deploy waits for them. Until it is applied, the approver's reading of the `infra/` diff (Verify flags it in `SENSITIVE_PATHS`) and
of the plan the deploy prints is the only control on inline grants.

**The pipeline's own roles have their own boundary (T-1315).** The four `zuz-prod-pipeline-*` roles (pipeline service, verify build,
deploy build, starter) are created by the operator's apply of `envs/prod-pipeline`, not by `zuz-deploy`. They cannot carry
`zuz-prod-boundary`: it allows only ecr, logs, secretsmanager, kms, ses and sms-voice (so no codepipeline or codebuild) and denies writing
the pipeline's parameters, bucket, key and secret, which is exactly what those roles do. They carry `zuz-prod-pipeline-boundary` instead
(`aws_iam_policy.pipeline_boundary`, created by `envs/prod` before `envs/prod-pipeline`): `Allow *` minus every IAM write and minus
passing or assuming `zuz-deploy` and `zuz-break-glass`, the same two lists as `zuz-prod-boundary` (shared locals), and none of the
pipeline guard. `envs/prod-pipeline` composes its ARN from the partition, the prod account and the name, and reads it with a data source.
It is in `guard.sh`'s guarded list, and `zuz-prod-boundary-guard` denies `zuz-deploy` any version, delete or tag change on it; it, too,
changes only by an operator apply. A test judges every action and resource the four roles grant against its rendering.

**The service roles' boundary (T-1405).** `zuz-prod-backup` and the RDS Enhanced Monitoring role carry `zuz-prod-service-role-boundary`
(`aws_iam_policy.service_role_boundary`: `Allow *`, the same two IAM denies, the break-glass alarm deny and the pipeline guard's statements, all from the same locals as `zuz-prod-boundary`; zuz-prod-backup keeps what it had under T-1314), not `zuz-prod-boundary`, which T-1401 turns into an
allow-list that would stop AWS Backup and the `RDSOSMetrics` log writes. It and the two roles with their policy attachments are in
`guard.sh`'s guarded list, and `zuz-prod-boundary-guard` (`DenyServiceRoleChanges`) refuses `zuz-deploy` any retrust, policy, boundary, tag or delete
change on them. Apply order is unchanged: `envs/prod` (which creates every boundary) before `envs/prod-pipeline`.

**What `guard.sh` refuses, and what it passes.** It refuses a plan that changes a guarded address (`zuz-deploy`, `zuz-break-glass`, their
attachments, `zuz-iam-scope` and the pipeline guard), any `aws_iam_*` change that names a guarded role (`role`, `roles`, `name`,
`role_name` or an `arn` ending in the role), and any `aws_iam_*` change whose `role`, `roles`, `name`, `role_name` or `arn` is unknown until
apply. A new IAM role or policy has an unknown `arn`, so it is refused; a release that adds one stops at Deploy with `DEPLOY REFUSED`, before
any mark or apply. It does **not** refuse a new `aws_iam_role_policy` or attachment on an existing, non-guarded `zuz-*` role, whose target
is known: that passes. Approvers must still read every IAM diff in a release (Verify lists it under `SENSITIVE_PATHS`) and in the plan the
deploy prints; the guard is a tripwire, not the control. When it refuses, the operator applies `envs/prod` by hand (next section), then
starts the pipeline again; never retry around the gate.

**Applying `envs/prod` by hand.** Do not run a full apply at a new release commit: that skips the deploy's migrate-first order and the
soak. Either (a) apply at prod's currently deployed tag and digests: read `/zuz/prod/deployed-image-tag` and that tag's release record
(`/zuz/release/images/<tag>`) and pass them as `image_tag` and `image_digests`, with the rest of prod's `TERRAFORM_VARS` (including
`ecr_registry` from `envs/shared`'s `ecr_replica_registry` output); or (b) apply only the guarded IAM resources with `-target`. Review
the plan first; it should show only the IAM change.

**What the guard does not stop.** A guarded principal that keeps IAM write rights (`iam:CreateRole`, `CreateUser`, `AttachRolePolicy`
on others) can create a new, unguarded principal and act through it. Only an Organizations service control policy (the account layout,
Group A) or removing those rights closes that; T-0083's audit prints such principals as "can escape the guard". The account's root user
and the exempt administrators are not guarded at all: the guard narrows who can act, it is not a wall against an administrator.

## The break-glass trust (T-1297)

`zuz-break-glass` (AdministratorAccess, one-hour sessions) is assumed from club-shared's Identity Center permission-set roles, chained.
A federated session never carries `aws:MultiFactorAuthPresent`, so the trust does not ask for it. What it requires instead:

- **Precondition: MFA must be required in the Identity Center settings** (Settings, Authentication, Multi-factor authentication: "Every time they sign in", or at least for the permission sets named here). The trust cannot see it; if it is off, break-glass is one password away from an administrator.
- **Principals.** The trust's principal is club-shared's account root (`arn:<partition>:iam::<shared_account_id>:root`), narrowed by `ArnLike` on `aws:PrincipalArn` to each pattern in `break_glass_principal_arns`. Write each as `arn:<partition>:iam::<shared_account_id>:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_<set>_????????????????` (16 `?`): the `*` before the name covers the optional region segment of the path and the 16 `?` match the per-provisioning id, so a re-provisioned permission set (a new role with a new id) keeps working (the `*` stands only for the region segment, the id is 16 `?` or its 16 hex and never a `*`: the set name is literal, and a pattern that names no set, or has a `*` inside the name, is refused), which a principal ARN, resolved to a role id when the trust is saved, would not. No account id is hardcoded in code. The plan refuses (two `terraform_data` preconditions) any element that is not pinned to `shared_account_id`, the `aws-reserved/sso.amazonaws.com/` path and an `AWSReservedSSO_` name, and any element naming the prod account, so prod's own roles cannot walk into break-glass.
- **Set names that share a prefix.** A trailing `_*` would match `AWSReservedSSO_ZuzAdmin_ReadOnly_<id>` as well as `AWSReservedSSO_ZuzAdmin_<id>`, so the plan refuses an id written as `*` (T-1379). The 16 `?` match exactly 16 characters, the length of the provisioning id, and a `<set>_X` role carries its own `_<id>` after the extra name, so it is longer and cannot match. The set name itself may not contain `_` or `*`: the plan refuses it. `envs/prod-access` pins the same way (T-1311).
- **Session name.** `sts:RoleSessionName` must match `break-glass-*`. The caller chooses the session name, so the IdP does not verify it: it labels the CloudTrail record and the page, it does not prove who the caller is.
- **One hour.** `max_session_duration` is 3600; a chained session is capped at one hour anyway.
- **It pages.** An EventBridge rule in `envs/prod` matches every `AssumeRole` of `zuz-break-glass` (`eventSource sts.amazonaws.com`, `requestParameters.roleArn` the role's ARN) and targets the alarms module's pages topic. `sts:AssumeRole` is a read-only CloudTrail management event, which EventBridge delivers only to a rule in state `ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS`; the rule has it. It is the fast path for the prod region. The rule and its target are in `guard.sh`'s guarded set, and `zuz-deploy` is denied changing them (`DenyBreakGlassAlarm`). T-1311 adds the same alarm for `OrganizationAccountAccessRole` (`access_role_assumed`, rule and target, same guarded set and deny). **Every region (T-1380).** `envs/shared` adds, on the organization trail's log group `/zuz/org-cloudtrail` (multi-region, global events included), a metric filter and an alarm for each of the two roles (namespace `ZuzAudit`, the filter pattern names the exact role ARN in the prod account) and pages through the topic `zuz-shared-pages`, whose subscription is the same pager endpoint (the `pager_endpoint` variable of `envs/shared`, supplied at apply). An assume through any region's or the global STS endpoint is therefore seen. A call in the prod region may page twice (the rule and the alarm): accepted. The alarm is slower than the rule: log delivery plus the 300 s alarm period can take about 15 minutes. While an alarm stays in ALARM, a second assume in the same period gives no new page. A cross-account call is also logged in the caller's account with the same role ARN, so the metric may count 2 for one call, which is still one page. Calls made from club-shared are seen even before prod joins the organization; calls from outside the organization's accounts are not seen. Confirm the pager subscription of `zuz-shared-pages` as for prod's. The topic is encrypted with its own key (`alias/zuz-shared-pages`), whose policy lets `cloudwatch.amazonaws.com` use it from this account for these two alarms only. The apply of `envs/shared` needs the new required variable `pager_endpoint`: put it in a tfvars file kept outside the repository (not `-var`, which lands in shell history).
- **Open question.** Whether a cross-account `AssumeRole` is delivered to the prod account's event bus (the call is logged in both accounts' trails, but delivery to the target account's default bus is what the rule needs) is not settled by documentation we hold. The rehearsal settles it.

Rehearse after the owner applies: sign in to club-shared through Identity Center with the permission set, then
`aws sts assume-role --region <prod region> --role-arn <break_glass_role_arn output> --role-session-name break-glass-rehearsal --duration-seconds 3600`.
**Required gate: the page fired** (the pages topic's subscriber received it). If it did not, break-glass is not accepted as ready: record it
in T-1297 and fix delivery (for example a rule on the shared account's bus forwarded to prod) before relying on the role. Resolve the page as a
rehearsal. A session name without the prefix must be refused with `AccessDenied`.
**Page-fired gate for the shared alarm (T-1380), owner steps after the apply:** assume each of the two roles once from outside the prod region (the global endpoint, or another allowed region) and confirm the pager receives a page from `zuz-shared-pages`; record the observed delivery delay and that the real page arrived.

## Design and threat model (T-0096)

The pipeline is Source, Verify, Approve, Deploy, started only by hand or by `release.yml`'s handoff (no trigger). Source pins one commit of
`main`. Verify (build role `zuz-prod-pipeline-verify`) runs `verify.sh` embedded in the project, never read from the revision: it checks the
commit is on `main` and every commit since prod's last release came through a reviewed pull request, resolves the five image digests from
ECR (`describe-images` by tag in club-shared's registry, then waits for the replica in the pipeline's region), and exports `PROD_COMMIT`, `COMPARE_URL`, `SENSITIVE_PATHS`,
`PROVENANCE` and `IMAGE_DIGESTS`. Approve carries the compare link and the Verify log link. Deploy (`zuz-prod-pipeline-deploy`) runs the soak
gate, then the record check (`record.sh` compares the release record to Verify's digests: two independent sources, ECR and the record, which must agree), then installs the pinned Terraform and runs
`tools/release/deploy/deploy.sh` as `zuz-deploy`. The threat is a compromised or careless change reaching prod: so the gate and the record
check are embedded, nothing of the revision runs before them, the approval is a separate principal group, and the roles cannot write
this root's own state.

## Approving a release

1. Open the pipeline in the console (`pipeline_name`) and the pending Approve action. Open the compare link: read the whole diff.
2. Read `SENSITIVE_PATHS` (infra, IAM, migrations, workflows): each needs a reason you accept. Read `PROVENANCE`: a count of commits not
   via reviewed pull requests, or ones accepted by exception, must be what you expect.
3. Open the Verify log link and read `IMAGE_DIGESTS` there: they are the digests that will run (T-0096 decision (a)).
4. Approve only then. Only the approver group or permission set holds `codepipeline:PutApprovalResult`.

## When Deploy refuses

`GATE REFUSED` (the soak: staging has not run the tag long enough, or staging's marker or record is unsettled; or prod moved since Verify, so
`PROD_COMMIT` is stale) and `DEPLOY REFUSED` (the release record does not equal Verify's digests, the guard.sh check above, or an account
check) are the controls working. Read the reason, fix its cause (wait for the soak, or apply `envs/prod` by hand), and start
a new execution. A mismatch between the release record and the ECR digests may mean tampering: stop, investigate and escalate; do not
rewrite the record to make it agree. A refusal is never retried by hand around the gate: no re-running a command from the build in a shell, no editing the
parameters it reads.

## Dated reminders

The repo keeps no separate calendar of dated reminders (`docs/runbooks/README.md`'s table is for alarms; `docs/ops/phase-1-rollout-plan.md`'s calendar is the rollout's), so this one lives here. The owner also puts it in their calendar.

- **2030-03-01: HashiCorp's security key `72D7468F` (fingerprint `C874011F0AB405110D02105534365D9472D7468F`) expires.** From that day every prod deploy refuses with the `EXPKEYSIG` line (`DEPLOY REFUSED: ... signed by an expired HashiCorp key`). By 2030-01-01: fetch `https://www.hashicorp.com/.well-known/pgp-key.txt`, check it with `gpg --show-keys` (same fingerprint and a later expiry, or a new key announced by a HashiCorp bulletin), and replace `infra/terraform/modules/prod-pipeline/keys/hashicorp-security.asc` in a card of its own (with the fingerprint literal if the key changed).
- Source of the date: `gpg --show-keys` on the embedded `keys/hashicorp-security.asc` shows the primary key and its signing subkey `[expires: 2030-03-01]`; T-1327's PR records that output and the date fetched.

## Rolling back

Start the pipeline with the earlier tag's commit (`start-pipeline-execution` with `--source-revisions` for that commit, as `release.yml`
does). The gate lets a tag from prod's own deployed-image-tag history through without a soak; Verify finds an empty or reversed range
(the proposed commit is an ancestor of prod's); the approval still applies, so an approver still reads and approves it. A rollback does not
undo a migration: migrations are expand-only, so the older images tolerate the newer schema. Rolling back to a commit from before T-1326 or T-1314 would
revert `deploy_iam` and the boundary, and `guard.sh` refuses that plan: roll back to such a commit only by an operator's hand apply.

## Apply order

IAM refuses a trust policy that names a role that does not exist yet, and the two roots name each other's roles (docs/setup/release.md,
T-0078's apply order). In order:

0. `envs/prod-access` (T-1311, `docs/setup/prod-access.md`): creates `OrganizationAccountAccessRole` in prod, which prod (an invited
   account) does not have, so the first `envs/prod` apply has a role to assume. Every reference to that role on this page (the guard's
   `ExemptRoles`, `admin_role_names`, `AdministrationRoles`) keeps its name and stays true; staging's is the Organizations-created one.
1. `envs/shared` with the default `prod_pipeline_cutover=false` (T-0078): it creates `zuz-github-prod-handoff`, leaves the prod CI role on its
   closed trust, and outputs `ecr_replica_registry`. Set `AWS_PROD_HANDOFF_ROLE_ARN`.
2. Operator hand applies of `envs/prod` (these need `ecr_replica_registry` from step 1): T-1326, then T-1314 (with T-1315's
   `zuz-prod-pipeline-boundary`), then any other guarded change, each as in "Applying `envs/prod` by hand". All before the first prod
   pipeline deploy, and the boundary policy before step 3, which reads it.
3. `envs/prod-pipeline` (T-0081, T-0084, T-0085, T-0096, T-1302, T-1315): the starter's trust names `zuz-github-prod-handoff`, which must
   exist already, and every role carries `zuz-prod-pipeline-boundary`, which step 2 created: a plan before step 2 fails when it reads
   the policy: the AWS provider's `data "aws_iam_policy"` gets `NoSuchEntity` ("no IAM policy found") for `zuz-prod-pipeline-boundary`,
   and that error means `envs/prod` has not been applied yet (the provider's exact wording varies by version). The data source's
   postcondition ("apply envs/prod first (T-1315)") is only the backstop, for a read that returns something other than that policy; with
   the real provider the `NoSuchEntity` comes first (T-1403). Apply it again whenever a later card changes it (T-1302's deploy body first).
4. **Only once T-1302 is applied** to `envs/prod-pipeline`: `envs/shared` with `-var prod_pipeline_cutover=true`. Expect one in-place
   change, `zuz-github-ci-prod`'s trust. **Applying it before T-1302 leaves prod with no deploy path.** Back-out: apply with `false`.
5. T-0079's repository variables (`PROD_PIPELINE_NAME` from this root's `pipeline_name`).

## First prod deploy: checks

The first deploy exercises things that could not be tested before it. Watch the deploy build's log for each; if one fails, the pipeline
stays refused (nothing is retried by hand around the gate) and the fix is a new card.

- **`AWS_PROFILE=ci` chaining in Terraform.** The build exports `AWS_PROFILE=ci`; `configure-profiles.sh --codebuild` writes `ci`
  (`credential_source = EcsContainer`) with `deploy` and `staging` chained from it by `source_profile`. Whether Terraform's S3 backend and
  aws providers follow that chain in CodeBuild is not confirmed. Look for: the `sts get-caller-identity --profile deploy` check passing,
  then `init` reaching the state bucket and the plan running as `zuz-deploy` in the prod account. If not: `deploy.sh` must re-assume
  between phases in this mode (a new card).
- **Node >= 22 on `aws/codebuild/standard:7.0`.** The smoke phase needs the repository's `engines` (Node >= 22). Nothing in the build prints `node --version`: check it before the first deploy (a
  one-off CodeBuild run of the image, or the image's documentation). If the image's default is older, the buildspec must select a runtime (`runtime-versions`) or the module's
  `codebuild_image` must change (a new card).
- **The 1-hour chained-session limit.** AWS caps a role-chained session at one hour whatever the role's `max_session_duration`; `zuz-deploy`
  is reached by chaining from the CodeBuild role. The CLI refreshes chained profiles itself; a single Terraform apply or migration that
  runs past an hour on one session may fail with `ExpiredToken`. Look for the deploy's total time and any `ExpiredToken`. If it happens,
  recover the lock (next item) before running the pipeline again; split a long migration.
- **Recovering an S3 state lock** left by a build that timed out or whose session expired mid-apply:
  1. confirm in the CodeBuild console that no deploy build is running;
  2. read the lock id from the error (`Lock Info: ID`);
  3. as an operator, not the pipeline, run `terraform force-unlock <id>` in `infra/terraform/envs/prod` with the same backend config
     (`backend.hcl`: the state key `envs/prod.tfstate`, and the DynamoDB lock table it names); `force-unlock` removes the lock item, and
     the item is never deleted by hand while a build may still hold it;
  4. run a plan before any new pipeline execution, because the interrupted apply may have changed resources;
  5. leave `/zuz/prod/deploy-in-progress` alone: `deploy.sh` keeps it until a deploy succeeds, and it is evidence of the interrupted apply.
     It clears on the next successful deploy. If you must clear it by hand, only after that plan is clean or reviewed and the
     investigation is written up.
- **GPG verification of HashiCorp's `SHA256SUMS`** in the deploy build is T-1327. Until it lands the build trusts the pinned hash alone.
  Once it has: look for `gpg` present on `aws/codebuild/standard:7.0` and the signature check passing before the zip is unpacked.
- **The `codeconnections:FullRepositoryId` condition** on `UseConnection` for the three pipeline roles is T-1328 (T-1304 does not cover
  it). Once it has landed: look for the Source action and both build clones succeeding under it. If the Source action is denied, the
  condition stays on the two build roles only.
