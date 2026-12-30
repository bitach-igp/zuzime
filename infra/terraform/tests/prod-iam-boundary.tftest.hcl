# T-1314 (option D, owner decision 2026-12-10), rebuilt by T-1401 ("option 1 with a positive allow-list", owner decision 2026-12-10): prod's
# permission boundaries. zuz-prod-boundary is an allow-list: one Allow of the services some ZuZ runtime role uses (ecr, logs, secretsmanager,
# kms, ses, sms-voice), so every other service (ec2, route53, sqs, dynamodb, the pipeline's codepipeline and codebuild) is outside the ceiling and
# refused; plus T-1314's IAM-write and guarded-role denies, the break-glass alarm deny, the pipeline's data (parameters, artifact bucket,
# GitHub token secret, key alias and key), and a compact fence for each allowed service that could reach a legacy resource: secrets and log
# groups by ZuZ name (the very patterns zuz-deploy's fence uses), SES and SMS by the send allow-list, KMS by the Project tag. The two roles an
# AWS service assumes (zuz-prod-backup, the RDS Enhanced Monitoring role) carry zuz-prod-service-role-boundary (Allow *, the IAM denies)
# instead, since they need what the allow-list and fences refuse. zuz-deploy gets the matching denies in a small managed policy of its own
# (zuz-prod-boundary-guard): every zuz-* role but those two needs zuz-prod-boundary, those two need the service-role boundary, none of the
# boundaries may change, and the two service roles may not be re-trusted or re-policied. Providers are mocked, so nothing reaches AWS. The fence
# evaluator (tests/fence-evaluator, with its Allow ceiling) judges the renderings against probes, and against the grants of the runtime roles.
# Not covered: that AWS accepts iam:CreateRole under these statements (the operator's post-apply check does), and AWS's own managed
# policies (the probes for AmazonECSTaskExecutionRolePolicy list its documented actions).

mock_provider "aws" {
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:il-central-1:333333333333:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:il-central-1:333333333333:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

mock_provider "aws" {
  alias = "dr"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

mock_provider "aws" {
  alias = "ses"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

# T-1307: the roots' aws.edge provider (CloudFront, us-east-1), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "edge"
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

mock_provider "aws" {
  alias = "dns"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

# infra/preview creates the PR's database with a null_resource; its provisioners do not run in a plan.


# A real apply knows the boundary's ARN; the mock is given the one AWS would return, so the plans below can compare it.
override_resource {
  target = aws_iam_policy.deploy_boundary
  values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-boundary" }
}

override_resource {
  target = aws_iam_policy.pipeline_boundary
  values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary" }
}

override_resource {
  target = aws_iam_policy.deploy_boundary_guard
  values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard" }
}

override_resource {
  target = aws_iam_policy.service_role_boundary
  values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary" }
}

variables {
  # zuz-prod-boundary's probes (account 333333333333). `aws:ResourceTag/Project` in the context is the tag of the resource being changed (absent:
  # untagged). Outside the allow-list a probe is refused by the ceiling alone; inside it, by the statement the key names.
  boundary_probes = {
    pipeline_approve                   = { action = "codepipeline:PutApprovalResult", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release/Approve/Manual", denied = true }
    pipeline_start                     = { action = "codepipeline:StartPipelineExecution", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = true }
    pipeline_update                    = { action = "codepipeline:UpdatePipeline", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = true }
    pipeline_read_is_outside_the_list  = { action = "codepipeline:GetPipelineState", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = true }
    pipeline_other_is_outside_the_list = { action = "codepipeline:StartPipelineExecution", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-other", denied = true }
    build_deploy_start                 = { action = "codebuild:StartBuild", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-prod-deploy", denied = true }
    build_verify_update                = { action = "codebuild:UpdateProject", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-prod-verify", denied = true }
    build_other_is_outside_the_list    = { action = "codebuild:StartBuild", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-other", denied = true }
    pipeline_role_passrole             = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy", denied = true }
    pipeline_params_put                = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:333333333333:parameter/zuz/prod/pipeline/terraform-vars", denied = true }
    other_param_is_outside_the_list    = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:333333333333:parameter/zuz/prod/other", denied = true }
    artifact_bucket_put                = { action = "s3:PutObject", resource = "arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333/source/x.zip", denied = true }
    artifact_bucket_policy             = { action = "s3:PutBucketPolicy", resource = "arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333", denied = true }
    other_bucket_is_outside_the_list   = { action = "s3:PutObject", resource = "arn:aws:s3:::zuz-prod-logs-333333333333/x", denied = true }
    # In the list (kms), so only ArtifactKey refuses these: the key is tagged, as ZuZ's keys are.
    artifact_key_disable           = { action = "kms:DisableKey", resource = "arn:aws:kms:eu-west-1:333333333333:key/11111111-1111-1111-1111-111111111111", denied = true, context = { "kms:ResourceAliases" = ["alias/zuz-prod-pipeline-artifacts"], "aws:ResourceTag/Project" = ["zuz"] } }
    other_tagged_key_disable_stays = { action = "kms:DisableKey", resource = "arn:aws:kms:eu-west-1:333333333333:key/11111111-1111-1111-1111-111111111111", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    artifact_key_alias_delete      = { action = "kms:DeleteAlias", resource = "arn:aws:kms:eu-west-1:333333333333:alias/zuz-prod-pipeline-artifacts", denied = true }
    github_secret_put              = { action = "secretsmanager:PutSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/pipeline/github-read-token-AbCdEf", denied = true }
    assume_break_glass             = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-break-glass", denied = true }
    assume_access_role             = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/OrganizationAccountAccessRole", denied = true }
    assume_task_role_is_outside    = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = true }
    connection_delete              = { action = "codeconnections:DeleteConnection", resource = "arn:aws:codeconnections:eu-west-1:333333333333:connection/abc", denied = true }
    alarm_rule_delete              = { action = "events:DeleteRule", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-break-glass-assumed", denied = true }
    alarm_rule_retarget            = { action = "events:PutTargets", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-access-role-assumed", denied = true }
    other_rule_is_outside_the_list = { action = "events:PutRule", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-other", denied = true }
    iam_inline_star_policy         = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = true }
    iam_passrole_deploy            = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-deploy", denied = true }
    iam_passrole_task_is_outside   = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = true }
    # The ceiling refuses what no runtime role uses (T-1401): the card's two examples, and the backup service the service-role boundary carries.
    route53_change_records                         = { action = "route53:ChangeResourceRecordSets", resource = "arn:aws:route53:::hostedzone/Z0000000000000000000", denied = true }
    sqs_send                                       = { action = "sqs:SendMessage", resource = "arn:aws:sqs:eu-west-1:333333333333:zuz-prod-queue", denied = true }
    ec2_describe                                   = { action = "ec2:DescribeInstances", resource = "*", denied = true }
    backup_copy_moved_to_the_service_role_boundary = { action = "backup:StartCopyJob", resource = "arn:aws:backup:eu-west-1:333333333333:backup-vault:zuz-prod", denied = true }
    # What the runtime roles do stays open.
    runtime_logs_stay_open         = { action = "logs:PutLogEvents", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:/zuz/prod/api:log-stream:x", denied = false }
    runtime_secret_read_stays_open = { action = "secretsmanager:GetSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = false }
    rds_master_secret_stays_open   = { action = "secretsmanager:GetSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:rds!db-00000000-0000-0000-0000-000000000000-AbCdEf", denied = false }
    # T-2186: a secret is written under the events prefix only; every ZuZ secret stays readable.
    events_secret_create            = { action = "secretsmanager:CreateSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/webhooks/whe_0123456789abcdef0123456789abcdef-AbCdEf", denied = false }
    events_secret_get               = { action = "secretsmanager:GetSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/webhooks/whe_0123456789abcdef0123456789abcdef-AbCdEf", denied = false }
    events_secret_describe          = { action = "secretsmanager:DescribeSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/webhooks/whe_0123456789abcdef0123456789abcdef-AbCdEf", denied = false }
    events_secret_put               = { action = "secretsmanager:PutSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/webhooks/whe_0123456789abcdef0123456789abcdef-AbCdEf", denied = false }
    events_secret_stage             = { action = "secretsmanager:UpdateSecretVersionStage", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/webhooks/whe_0123456789abcdef0123456789abcdef-AbCdEf", denied = false }
    events_secret_delete            = { action = "secretsmanager:DeleteSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/webhooks/whe_0123456789abcdef0123456789abcdef-AbCdEf", denied = false }
    runtime_secret_create           = { action = "secretsmanager:CreateSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = true }
    runtime_secret_put              = { action = "secretsmanager:PutSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = true }
    runtime_secret_stage            = { action = "secretsmanager:UpdateSecretVersionStage", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = true }
    runtime_secret_delete           = { action = "secretsmanager:DeleteSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = true }
    runtime_secret_policy           = { action = "secretsmanager:PutResourcePolicy", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = true }
    runtime_secret_restore          = { action = "secretsmanager:RestoreSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = true }
    runtime_secret_rotate           = { action = "secretsmanager:RotateSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = true }
    runtime_secret_replicate        = { action = "secretsmanager:ReplicateSecretToRegions", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = true }
    runtime_secret_tag              = { action = "secretsmanager:TagResource", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = true }
    events_other_prefix_create      = { action = "secretsmanager:CreateSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/webhooks-other/whe_0-AbCdEf", denied = true }
    events_other_environment_create = { action = "secretsmanager:CreateSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/staging/webhooks/whe_0-AbCdEf", denied = true }
    events_bare_prefix_create       = { action = "secretsmanager:CreateSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/webhooks-AbCdEf", denied = true }
    # The carve-out is a read-only one: the other actions on an RDS-managed secret stay refused (review of T-1401).
    rds_master_secret_describe_stays_open = { action = "secretsmanager:DescribeSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:rds!db-00000000-0000-0000-0000-000000000000-AbCdEf", denied = false }
    rds_master_secret_put_policy          = { action = "secretsmanager:PutResourcePolicy", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:rds!db-00000000-0000-0000-0000-000000000000-AbCdEf", denied = true }
    rds_master_secret_delete              = { action = "secretsmanager:DeleteSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:rds!db-00000000-0000-0000-0000-000000000000-AbCdEf", denied = true }
    rds_master_secret_rotate              = { action = "secretsmanager:RotateSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:rds!db-00000000-0000-0000-0000-000000000000-AbCdEf", denied = true }
    rds_master_secret_put_value           = { action = "secretsmanager:PutSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:rds!db-00000000-0000-0000-0000-000000000000-AbCdEf", denied = true }
    kms_decrypt_tagged_key                = { action = "kms:Decrypt", resource = "arn:aws:kms:eu-west-1:333333333333:key/11111111-1111-1111-1111-111111111111", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    kms_decrypt_untagged_key              = { action = "kms:Decrypt", resource = "arn:aws:kms:eu-west-1:333333333333:key/22222222-2222-2222-2222-222222222222", denied = true }
    kms_decrypt_key_of_other_tag          = { action = "kms:Decrypt", resource = "arn:aws:kms:eu-west-1:333333333333:key/22222222-2222-2222-2222-222222222222", denied = true, context = { "aws:ResourceTag/Project" = ["legacy"] } }
    kms_describe_untagged_stays           = { action = "kms:DescribeKey", resource = "arn:aws:kms:eu-west-1:333333333333:key/22222222-2222-2222-2222-222222222222", denied = false }
    ses_send_zuz_identity                 = { action = "ses:SendEmail", resource = "arn:aws:ses:eu-west-1:333333333333:identity/zuz.example", denied = false }
    ses_send_zuz_configuration_set        = { action = "ses:SendEmail", resource = "arn:aws:ses:eu-west-1:333333333333:configuration-set/zuz-prod", denied = false }
    ses_send_shared_identity              = { action = "ses:SendEmail", resource = "arn:aws:ses:il-central-1:333333333333:identity/shared.example", denied = false }
    ses_send_legacy_identity              = { action = "ses:SendEmail", resource = "arn:aws:ses:eu-west-1:333333333333:identity/legacy.example", denied = true }
    ses_manage_legacy_identity            = { action = "ses:DeleteEmailIdentity", resource = "arn:aws:ses:eu-west-1:333333333333:identity/legacy.example", denied = true }
    ses_manage_shared_identity            = { action = "ses:PutEmailIdentityDkimAttributes", resource = "arn:aws:ses:il-central-1:333333333333:identity/shared.example", denied = true }
    sms_send_shared_number                = { action = "sms-voice:SendTextMessage", resource = "arn:aws:sms-voice:eu-west-1:333333333333:phone-number/phone-0123456789abcdef0123456789abcdef", denied = false }
    sms_send_legacy_pool                  = { action = "sms-voice:SendTextMessage", resource = "arn:aws:sms-voice:eu-west-1:333333333333:pool/pool-0123456789abcdef0123456789abcdef", denied = true }
    sms_release_shared_number             = { action = "sms-voice:ReleasePhoneNumber", resource = "arn:aws:sms-voice:eu-west-1:333333333333:phone-number/phone-0123456789abcdef0123456789abcdef", denied = true }
    logs_legacy_lambda_group_delete       = { action = "logs:DeleteLogGroup", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:/aws/lambda/legacy-etl", denied = true }
    logs_legacy_rds_group_read            = { action = "logs:GetLogEvents", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:/aws/rds/instance/legacy-mariadb/error:log-stream:x", denied = true }
    logs_legacy_other_group_write         = { action = "logs:PutLogEvents", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:/legacy/metabase:log-stream:x", denied = true }
    logs_zuz_waf_group_create             = { action = "logs:CreateLogGroup", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:aws-waf-logs-zuz-prod", denied = false }
    secret_legacy_read                    = { action = "secretsmanager:GetSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:legacy/db-AbCdEf", denied = true }
    secret_legacy_delete                  = { action = "secretsmanager:DeleteSecret", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:legacy/db-AbCdEf", denied = true }
    s3_legacy_state_read                  = { action = "s3:GetObject", resource = "arn:aws:s3:::bpay-terraform-state/envs/prod.tfstate", denied = true }
    rds_legacy_delete                     = { action = "rds:DeleteDBInstance", resource = "arn:aws:rds:eu-west-1:333333333333:db:legacy-mariadb", denied = true }
  }

  # The two service roles' probes (T-1401): what AWS Backup and RDS Enhanced Monitoring do, which zuz-prod-boundary refuses. The service-role
  # boundary allows them; the same set against zuz-prod-boundary is the broken version (a backup role on the wrong boundary).
  service_probes = {
    backup_copy_to_the_locked_vault       = { action = "backup:StartCopyJob", resource = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked", denied = false }
    backup_start_job                      = { action = "backup:StartBackupJob", resource = "arn:aws:backup:eu-west-1:333333333333:backup-vault:zuz-prod", denied = false }
    backup_rds_snapshot_awsbackup_name    = { action = "rds:CreateDBSnapshot", resource = "arn:aws:rds:eu-west-1:333333333333:snapshot:awsbackup:job-0123456789ab", denied = false }
    backup_rds_describe                   = { action = "rds:DescribeDBInstances", resource = "*", denied = false }
    backup_ec2_snapshot                   = { action = "ec2:CreateSnapshot", resource = "arn:aws:ec2:eu-west-1::snapshot/*", denied = false }
    backup_dynamodb_backup                = { action = "dynamodb:CreateBackup", resource = "arn:aws:dynamodb:eu-west-1:333333333333:table/zuz-prod-lock", denied = false }
    backup_restore_passes_a_role          = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = false }
    monitoring_creates_the_os_metrics_log = { action = "logs:CreateLogGroup", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:RDSOSMetrics", denied = false }
    monitoring_writes_the_os_metrics_log  = { action = "logs:PutLogEvents", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:RDSOSMetrics:log-stream:db-ABCDEFGHIJKLMNOPQRSTUVWXYZ", denied = false }
    teeth_iam_write                       = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true }
    teeth_assume_break_glass              = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-break-glass", denied = true }
    teeth_pass_deploy                     = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-deploy", denied = true }
  }

  # Granted by AmazonECSTaskExecutionRolePolicy (AWS's, attached to every ECS execution role), as its documentation lists them; the resource is the
  # one AWS evaluates (the policy says "*"; a log write is judged on the log group). Taken with the roles' own grants below.
  ecs_execution_managed_probes = {
    ecr_authorization_token = { action = "ecr:GetAuthorizationToken", resource = "*", denied = false }
    ecr_layer_availability  = { action = "ecr:BatchCheckLayerAvailability", resource = "arn:aws:ecr:eu-west-1:222222222222:repository/zuz/api", denied = false }
    ecr_layer_download      = { action = "ecr:GetDownloadUrlForLayer", resource = "arn:aws:ecr:eu-west-1:222222222222:repository/zuz/api", denied = false }
    ecr_image_read          = { action = "ecr:BatchGetImage", resource = "arn:aws:ecr:eu-west-1:222222222222:repository/zuz/api", denied = false }
    logs_create_stream      = { action = "logs:CreateLogStream", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:/zuz/zuz-prod-api-il:log-stream:ecs/api/0123456789abcdef", denied = false }
    logs_put_events         = { action = "logs:PutLogEvents", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:/zuz/zuz-prod-api-il:log-stream:ecs/api/0123456789abcdef", denied = false }
    migrate_logs_put_events = { action = "logs:PutLogEvents", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:/zuz/zuz-prod-migrate:log-stream:ecs/migrate/0123456789abcdef", denied = false }
  }

  # T-1405 review: the probes of the pipeline guard, the alarm and the IAM denies (the set zuz-prod-boundary's own tests used before T-1401's
  # allow-list), which the service-role boundary must still refuse; the same boundary keeps them allowed elsewhere.
  service_guard_probes = {
    pipeline_approve               = { action = "codepipeline:PutApprovalResult", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release/Approve/Manual", denied = true }
    pipeline_start                 = { action = "codepipeline:StartPipelineExecution", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = true }
    pipeline_update                = { action = "codepipeline:UpdatePipeline", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = true }
    pipeline_read_stays_open       = { action = "codepipeline:GetPipelineState", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = false }
    pipeline_other_not_judged      = { action = "codepipeline:StartPipelineExecution", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-other", denied = false }
    build_deploy_start             = { action = "codebuild:StartBuild", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-prod-deploy", denied = true }
    build_verify_update            = { action = "codebuild:UpdateProject", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-prod-verify", denied = true }
    build_other_start_not_judged   = { action = "codebuild:StartBuild", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-other", denied = false }
    pipeline_role_passrole         = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy", denied = true }
    pipeline_params_put            = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:333333333333:parameter/zuz/prod/pipeline/terraform-vars", denied = true }
    other_param_put_not_judged     = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:333333333333:parameter/zuz/prod/other", denied = false }
    artifact_bucket_put            = { action = "s3:PutObject", resource = "arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333/source/x.zip", denied = true }
    artifact_bucket_policy         = { action = "s3:PutBucketPolicy", resource = "arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333", denied = true }
    other_bucket_put_not_judged    = { action = "s3:PutObject", resource = "arn:aws:s3:::zuz-prod-logs-333333333333/x", denied = false }
    artifact_key_disable           = { action = "kms:DisableKey", resource = "arn:aws:kms:eu-west-1:333333333333:key/11111111-1111-1111-1111-111111111111", denied = true, context = { "kms:ResourceAliases" = ["alias/zuz-prod-pipeline-artifacts"] } }
    other_key_disable_not_judged   = { action = "kms:DisableKey", resource = "arn:aws:kms:eu-west-1:333333333333:key/11111111-1111-1111-1111-111111111111", denied = false }
    artifact_key_alias_delete      = { action = "kms:DeleteAlias", resource = "arn:aws:kms:eu-west-1:333333333333:alias/zuz-prod-pipeline-artifacts", denied = true }
    github_secret_put              = { action = "secretsmanager:PutSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/pipeline/github-read-token-AbCdEf", denied = true }
    assume_break_glass             = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-break-glass", denied = true }
    assume_access_role             = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/OrganizationAccountAccessRole", denied = true }
    assume_task_role_not_judged    = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = false }
    connection_delete              = { action = "codeconnections:DeleteConnection", resource = "arn:aws:codeconnections:eu-west-1:333333333333:connection/abc", denied = true }
    alarm_rule_delete              = { action = "events:DeleteRule", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-break-glass-assumed", denied = true }
    alarm_rule_retarget            = { action = "events:PutTargets", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-access-role-assumed", denied = true }
    other_rule_put_not_judged      = { action = "events:PutRule", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-other", denied = false }
    iam_inline_star_policy         = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = true }
    iam_passrole_deploy            = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-deploy", denied = true }
    iam_passrole_task_stays_open   = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = false }
    runtime_logs_stay_open         = { action = "logs:PutLogEvents", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:/zuz/prod/api:log-stream:x", denied = false }
    runtime_secret_read_stays_open = { action = "secretsmanager:GetSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = false }
    backup_copy_stays_open         = { action = "backup:StartCopyJob", resource = "arn:aws:backup:eu-west-1:333333333333:backup-vault:zuz-prod", denied = false }
  }

  guard_probes = {
    # Deliberately not denied: iam:PermissionsBoundary is not a condition key of iam:UpdateAssumeRolePolicy, so a conditioned deny there would
    # deny every call. DenyGuardedRoles and the pipeline guard's PipelineRoles name the roles that must not be retrusted instead.
    update_assume_role_policy_is_deliberately_not_conditioned = { action = "iam:UpdateAssumeRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false }
    create_role_unbounded                                     = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    create_role_other_boundary                                = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-other"] } }
    create_role_bounded_allowed                               = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    put_role_policy_unbounded                                 = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    put_role_policy_other_boundary                            = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-other"] } }
    put_role_policy_bounded_allowed                           = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    attach_role_policy_unbounded                              = { action = "iam:AttachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    attach_role_policy_bounded_allowed                        = { action = "iam:AttachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    detach_role_policy_unbounded                              = { action = "iam:DetachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    delete_role_policy_unbounded                              = { action = "iam:DeleteRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    put_boundary_other_boundary                               = { action = "iam:PutRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-other"] } }
    put_boundary_bounded_allowed                              = { action = "iam:PutRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    delete_boundary_of_bounded_role                           = { action = "iam:DeleteRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    delete_boundary_of_role_without_one                       = { action = "iam:DeleteRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    # T-1401: the exemption of the two service roles is a NotResource, so a role outside zuz-* needs the boundary too (zuz-deploy is allowed to
    # change none of them anyway; this adds no refusal in practice, and the probe pins the reading of the statement).
    create_role_outside_zuz_needs_the_boundary_too           = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/OrganizationAccountAccessRole", denied = true }
    create_role_service_role_bounded_allowed                 = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    create_role_service_role_unbounded                       = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true }
    create_role_service_role_other_boundary                  = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    create_role_other_boundary_the_service_roles             = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    put_role_policy_on_service_role_with_the_deploy_boundary = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    # DenyServiceRoleChanges alone refuses these: the role carries the right boundary (or the action has no boundary key).
    service_role_retrust_backup               = { action = "iam:UpdateAssumeRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true }
    service_role_retrust_monitoring           = { action = "iam:UpdateAssumeRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring", denied = true }
    service_role_put_policy_bounded           = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    service_role_attach_bounded               = { action = "iam:AttachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    service_role_detach_bounded               = { action = "iam:DetachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    service_role_delete_policy_bounded        = { action = "iam:DeleteRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    service_role_put_boundary_bounded         = { action = "iam:PutRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    service_role_tag                          = { action = "iam:TagRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring", denied = true }
    service_role_delete_backup                = { action = "iam:DeleteRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true }
    service_role_delete_monitoring            = { action = "iam:DeleteRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring", denied = true }
    service_role_untag                        = { action = "iam:UntagRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true }
    service_role_read_stays_open              = { action = "iam:GetRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = false }
    service_boundary_new_version              = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", denied = true }
    service_boundary_set_default              = { action = "iam:SetDefaultPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", denied = true }
    service_boundary_delete                   = { action = "iam:DeletePolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", denied = true }
    service_boundary_tag                      = { action = "iam:TagPolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", denied = true }
    service_boundary_read_stays_open          = { action = "iam:GetPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", denied = false }
    create_role_service_linked_not_judged     = { action = "iam:CreateServiceLinkedRole", resource = "arn:aws:iam::333333333333:role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS", denied = false }
    get_role_stays_open                       = { action = "iam:GetRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false }
    policy_boundary_new_version               = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_boundary_set_default               = { action = "iam:SetDefaultPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_boundary_delete                    = { action = "iam:DeletePolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_boundary_delete_version            = { action = "iam:DeletePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_guard_new_version                  = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard", denied = true }
    policy_guard_delete                       = { action = "iam:DeletePolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard", denied = true }
    policy_boundary_read_stays_open           = { action = "iam:GetPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = false }
    pipeline_boundary_new_version             = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = true }
    pipeline_boundary_set_default             = { action = "iam:SetDefaultPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = true }
    pipeline_boundary_delete                  = { action = "iam:DeletePolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = true }
    pipeline_boundary_delete_version          = { action = "iam:DeletePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = true }
    pipeline_boundary_tag                     = { action = "iam:TagPolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = true }
    pipeline_boundary_read_stays_open         = { action = "iam:GetPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = false }
    create_role_other_boundary_the_pipelines  = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary"] } }
    put_boundary_other_boundary_the_pipelines = { action = "iam:PutRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary"] } }
    policy_other_new_version_not_judged       = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-tag-fence", denied = false }
  }
  # T-1401: the shared SES identity, the SMS origination identity and the extra configuration set, as prod names them: they size the send fence.
  shared_ses_identity_arn    = "arn:aws:ses:il-central-1:333333333333:identity/shared.example"
  ses_configuration_set      = "zuz-prod-notify"
  eum_send_resource_arns     = ["arn:aws:sms-voice:eu-west-1:333333333333:phone-number/phone-0123456789abcdef0123456789abcdef", "arn:aws:sms-voice:eu-west-1:333333333333:configuration-set/zuz-prod-sms"]
  account_id                 = "333333333333"
  shared_account_id          = "222222222222"
  hosted_zone_id             = "Z0000000000000000000"
  member_app_url             = "https://app.zuz.example"
  ecr_registry               = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
  image_tag                  = "abc1234"
  image_digests              = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
  locked_backup_vault_arn    = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
  webhook_provider_cidrs     = ["198.51.100.0/24"]
  pager_endpoint             = "https://events.pager.example/integration/test/enqueue"
  markets                    = ["il", "us"]
  break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
}

run "prod_certificate_database_group_and_boundary_policies" {
  command = apply

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [aws_acm_certificate.this, module.rds.aws_security_group.this, aws_iam_policy.deploy_boundary, aws_iam_policy.deploy_boundary_guard, aws_iam_policy.pipeline_boundary, aws_iam_policy.service_role_boundary]
  }
}

# ---- the boundary -----------------------------------------------------------------------------------------------------------

run "the_boundary_is_an_allow_list_with_denies_and_fences" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = aws_iam_policy.deploy_boundary.name == "zuz-prod-boundary" && aws_iam_policy.deploy_boundary.policy == data.aws_iam_policy_document.deploy_boundary.json
    error_message = "the boundary is the managed policy zuz-prod-boundary, carrying the document asserted below"
  }

  assert {
    condition     = output.deploy_boundary_arn == "arn:aws:iam::333333333333:policy/zuz-prod-boundary" && output.deploy_boundary_arn == aws_iam_policy.deploy_boundary.arn
    error_message = "deploy_boundary_arn is the boundary's ARN"
  }

  # The allow-list is exact: the services some runtime role uses (the audit is the comment above local.boundary_allow_actions and the
  # grants tests below), in one Allow, on every resource, with no condition and no NotAction.
  assert {
    condition = length([for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.effect == "Allow"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.deploy_boundary.statement :
      s.sid == "Ceiling" && toset(s.actions) == toset(["ecr:*", "logs:*", "secretsmanager:*", "kms:*", "ses:*", "sms-voice:*"]) && toset(s.resources) == toset(["*"]) && length(s.condition) == 0 && s.not_actions == null && s.not_resources == null
      if s.effect == "Allow"
    ])
    error_message = "zuz-prod-boundary has exactly one Allow: ecr, logs, secretsmanager, kms, ses and sms-voice (every action) on every resource, no condition. Nothing else (no wildcard service, no NotAction)"
  }

  # A service that names legacy resources by ZuZ-style names and is in the allow-list must carry its name fence; the five name patterns are
  # written once (local.legacy_fence_zuz_names, which zuz-deploy's own fence reads). Adding s3, ssm, rds or rds-db to the list without the fence fails here.
  assert {
    condition = alltrue([
      for svc, key in { "s3:*" = "s3", "rds:*" = "rds", "rds-db:*" = "rds", "ssm:*" = "ssm" } :
      !contains(local.boundary_allow_actions, svc) || anytrue([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.effect == "Deny" && try(contains(s.actions, svc), false) && toset(s.not_resources) == toset(local.legacy_fence_zuz_names[key])
      ])
    ])
    error_message = "every allowed service that has a ZuZ-name pattern (s3, rds, rds-db, ssm) carries its name fence from local.legacy_fence_zuz_names"
  }

  assert {
    condition = toset([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.sid]) == toset([
      "Ceiling", "DenyIamWrites", "DenyDeployRoles", "DenyBreakGlassAlarm", "DenyPipelineData", "ArtifactKey",
      "LegacySecrets", "RdsSecretsReadOnly", "SecretWrites", "LegacyLogs", "SendFenceAll", "SendFenceManage", "TagKms",
    ]) && length(data.aws_iam_policy_document.deploy_boundary.statement) == 13
    error_message = "the boundary holds the Ceiling, T-1314's three IAM and alarm denies, the pipeline's data, the artifact key, one name fence each for secrets and logs, the secret writes, the send fences and the KMS tag fence; nothing else (the pipeline's service-level statements are outside the allow-list, so the ceiling refuses them)"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.sid == "DenyIamWrites"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyIamWrites"
      ])) == toset([
      "iam:Create*", "iam:Delete*", "iam:Put*", "iam:Attach*", "iam:Detach*", "iam:Update*", "iam:Add*", "iam:Remove*", "iam:Set*",
      "iam:Tag*", "iam:Untag*", "iam:Upload*", "iam:Change*", "iam:Reset*", "iam:Enable*", "iam:Deactivate*", "iam:Resync*",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyIamWrites"
    ])) == toset(["*"])
    error_message = "a bounded role may make no IAM write anywhere, so it cannot widen itself or another role (kept although iam is outside the allow-list: a second line)"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.sid == "DenyDeployRoles"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyDeployRoles"
        ])) == toset(["iam:PassRole", "sts:AssumeRole", "sts:TagSession"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyDeployRoles"
    ])) == toset(["arn:aws:iam::333333333333:role/zuz-deploy", "arn:aws:iam::333333333333:role/zuz-break-glass"])
    error_message = "a bounded role may neither pass nor assume zuz-deploy or zuz-break-glass"
  }

  # guard.sh's guarded_roles=(...) is the one list of the two names (as T-1326's test uses it).
  assert {
    condition = toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyDeployRoles"])) == toset([
      for n in split(" ", regex("guarded_roles=\\(([^)]*)\\)", file("modules/prod-pipeline/scripts/guard.sh"))[0]) : "arn:aws:iam::333333333333:role/${n}"
    ])
    error_message = "the boundary's DenyDeployRoles names exactly guard.sh's two guarded roles"
  }

  # DenyBreakGlassAlarm is zuz-iam-scope's (two locals): compared so a copy cannot drift.
  assert {
    condition = alltrue([
      for a in ["actions", "resources"] : toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s[a] if s.sid == "DenyBreakGlassAlarm"])) == toset(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s[a] if s.sid == "DenyBreakGlassAlarm"]))
    ]) && toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyBreakGlassAlarm"])) == toset(["events:DeleteRule", "events:DisableRule", "events:PutRule", "events:RemoveTargets", "events:PutTargets"])
    error_message = "the boundary's DenyBreakGlassAlarm is zuz-iam-scope's: the same actions and the break-glass and access-role rules"
  }

  # The pipeline's data: DenyPipelineData is the parameters, artifact bucket, GitHub token secret and key alias statements of the pipeline guard
  # (the list zuz-prod-pipeline-guard renders), as one Deny; ArtifactKey is that statement verbatim (it carries the alias condition).
  assert {
    condition = alltrue([
      for a in ["Action", "Resource"] : toset(flatten([for g in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : g[a] if contains(["PipelineParameters", "ArtifactBucket", "GitHubTokenSecret", "ArtifactKeyAlias"], g.Sid)])) == toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s[lower(a) == "action" ? "actions" : "resources"] if s.sid == "DenyPipelineData"
      ]))
    ]) && one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.effect if s.sid == "DenyPipelineData"]) == "Deny" && length(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.condition if s.sid == "DenyPipelineData"])) == 0
    error_message = "DenyPipelineData denies exactly the actions and resources of the pipeline guard's PipelineParameters, ArtifactBucket, GitHubTokenSecret and ArtifactKeyAlias, unconditionally"
  }

  assert {
    condition = alltrue([
      for g in [one([for g in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : g if g.Sid == "ArtifactKey"])] : (
        toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "ArtifactKey"])) == toset(g.Action) &&
        toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "ArtifactKey"])) == toset(g.Resource) &&
        one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.effect if s.sid == "ArtifactKey"]) == "Deny" &&
        jsonencode([for c in one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.condition if s.sid == "ArtifactKey"]) : { (c.test) = { (c.variable) = tolist(c.values) } }]) == jsonencode([g.Condition])
      )
    ])
    error_message = "ArtifactKey is the pipeline guard's statement verbatim: actions, resources and the kms:ResourceAliases condition"
  }

  # The name fences read the same patterns as zuz-deploy's fence (one local): equal as sets, and the pattern text is written once.
  assert {
    condition = toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.not_resources if s.sid == "LegacyLogs"])) == toset(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacyLogs"])) && toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.not_resources if s.sid == "LegacySecrets"])) == toset(concat(
      tolist(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacySecrets"])), ["arn:aws:secretsmanager:*:333333333333:secret:rds!db-*"]
    )) && length(regexall("\"aws-waf-logs-zuz-\\*\"", file("envs/prod/main.tf"))) == 1 && length(regexall("secret:zuz/\\*\"", file("envs/prod/main.tf"))) == 1
    error_message = "LegacyLogs and LegacySecrets read zuz-deploy's own ZuZ-name patterns (secrets add RDS's managed master secret, which the migrate task's execution role reads), and the patterns are written once"
  }

  assert {
    condition = alltrue([
      for sid, svc in { LegacySecrets = "secretsmanager:*", LegacyLogs = "logs:*" } :
      one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.effect if s.sid == sid]) == "Deny" && toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == sid])) == toset([svc]) && try(length(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == sid])), 0) == 0
    ])
    error_message = "each name fence denies every action of its service (service:*) on everything but the ZuZ names, by NotResource"
  }

  # The RDS-managed master secret the migrate task reads is exempt from LegacySecrets for the two reads it needs and nothing else.
  assert {
    condition = one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.effect if s.sid == "RdsSecretsReadOnly"]) == "Deny" && toset(one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s.not_actions if s.sid == "RdsSecretsReadOnly"
      ])) == toset(["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]) && toset(one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "RdsSecretsReadOnly"
    ])) == toset(["arn:aws:secretsmanager:*:333333333333:secret:rds!db-*"])
    error_message = "RdsSecretsReadOnly denies every action but GetSecretValue and DescribeSecret on RDS-managed secrets (the carve-out of LegacySecrets is read-only)"
  }

  # T-2186: a secret is written under the events prefix only.
  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.sid == "SecretWrites"
      ]).effect == "Deny" && toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "SecretWrites"])) == toset([
      "secretsmanager:Create*", "secretsmanager:Delete*", "secretsmanager:Put*", "secretsmanager:Update*", "secretsmanager:Restore*", "secretsmanager:Rotate*",
      "secretsmanager:Cancel*", "secretsmanager:Replicate*", "secretsmanager:Remove*", "secretsmanager:Stop*", "secretsmanager:Tag*", "secretsmanager:Untag*",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.not_resources if s.sid == "SecretWrites"
    ])) == toset(["arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/webhooks/*"])
    error_message = "SecretWrites denies every write of a secret outside zuz/prod/webhooks/"
  }

  # The send fence: every ses and sms-voice action outside local.send_fence_allowed, and SendFenceManage and TagKms as T-1318 and T-1313 render them.
  assert {
    condition = toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.not_resources if s.sid == "SendFenceAll"])) == toset(local.send_fence_allowed) && toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "SendFenceAll"])) == toset(["ses:*", "sms-voice:*"]) && (
      toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.not_actions if s.sid == "SendFenceManage"])) == toset(local.send_fence_sends) &&
      toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "SendFenceManage"])) == toset(local.send_fence_shared) &&
      one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.effect if s.sid == "SendFenceManage"]) == "Deny"
    )
    error_message = "SendFenceAll denies ses and sms-voice outside the send allow-list; SendFenceManage is the send fence's own statement (every action but the sends, on the shared ARNs)"
  }

  assert {
    condition = toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.not_actions if s.sid == "TagKms"])) == toset(["kms:Describe*", "kms:Get*", "kms:List*"]) && toset(one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "TagKms"
      ])) == toset(["arn:aws:kms:*:333333333333:key/*"]) && one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.effect if s.sid == "TagKms"]) == "Deny" && jsonencode([
      for c in one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.condition if s.sid == "TagKms"]) : [c.test, c.variable, tolist(c.values)]
    ]) == jsonencode([["StringNotEquals", "aws:ResourceTag/Project", ["zuz"]]]) && length(regexall("sid\\s+= \"TagKms\"", file("envs/prod/main.tf"))) == 1
    error_message = "TagKms is the tag fence's KMS statement verbatim: every action but the reads on a key not tagged Project = zuz (one definition, local.tag_fence_tag_statements)"
  }

  # IAM counts a managed policy's characters without white space. This is the rendered document (output deploy_boundary_document, minified; the
  # provider sends single-element lists as strings, so its own is a little shorter), measured with this file's realistic inputs: the shared
  # identity, the SMS ARNs and the extra configuration set all widen the send allow-list. Owner bound (T-1401): about 4,600 or tighter; with T-2186's SecretWrites, 4,400.
  assert {
    condition     = length(replace(output.deploy_boundary_document, "/\\s/", "")) <= 4400
    error_message = "zuz-prod-boundary stays at 4,400 characters or fewer (IAM's limit is 6,144), measured ${length(replace(output.deploy_boundary_document, "/\\s/", ""))}"
  }

  assert {
    condition     = length(output.deploy_boundary_statements) == 13
    error_message = "the boundary exposes its 13 statements for the probes"
  }
}

# ---- the pipeline's boundary (T-1315) ---------------------------------------------------------------------------------------------
# zuz-prod-boundary cannot bound the zuz-prod-pipeline-* roles: its pipeline guard denies what they do. They get zuz-prod-pipeline-boundary:
# the same ceiling and IAM-escalation denies (the same two locals), and neither the pipeline guard nor the break-glass alarm deny.

run "the_pipeline_boundary_is_the_ceiling_and_the_iam_denies_without_the_pipeline_guard" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = aws_iam_policy.pipeline_boundary.name == "zuz-prod-pipeline-boundary" && aws_iam_policy.pipeline_boundary.policy == data.aws_iam_policy_document.pipeline_boundary.json && output.pipeline_boundary_arn == "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary"
    error_message = "the pipeline boundary is the managed policy zuz-prod-pipeline-boundary, carrying the document asserted below, and its ARN is an output"
  }

  assert {
    condition     = toset([for s in data.aws_iam_policy_document.pipeline_boundary.statement : s.sid]) == toset(["Ceiling", "DenyIamWrites", "DenyDeployRoles"]) && length(data.aws_iam_policy_document.pipeline_boundary.statement) == 3
    error_message = "exactly Ceiling, DenyIamWrites and DenyDeployRoles: no pipeline guard statement, no break-glass alarm statement, no fence"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.pipeline_boundary.statement : s if s.effect == "Allow"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.pipeline_boundary.statement :
      toset(s.actions) == toset(["*"]) && toset(s.resources) == toset(["*"]) && length(s.condition) == 0 && s.not_actions == null && s.not_resources == null
      if s.effect == "Allow"
    ]) && alltrue([for s in data.aws_iam_policy_document.pipeline_boundary.statement : length(s.condition) == 0])
    error_message = "one Allow of * on *, no conditions: a ceiling that grants nothing"
  }

  # The IAM denies are zuz-prod-boundary's own (one local): compared statement by statement, and the action list is written once in main.tf.
  assert {
    condition = alltrue([
      for sid in ["DenyIamWrites", "DenyDeployRoles"] : alltrue([
        for a in ["effect", "actions", "resources"] :
        jsonencode(one([for s in data.aws_iam_policy_document.pipeline_boundary.statement : s[a] if s.sid == sid])) == jsonencode(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s[a] if s.sid == sid]))
      ])
    ]) && length(regexall("iam:Create\\*", file("envs/prod/main.tf"))) == 1
    error_message = "the pipeline boundary's DenyIamWrites and DenyDeployRoles equal zuz-prod-boundary's (shared locals, the text is written once)"
  }

  assert {
    condition = length(replace(jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in data.aws_iam_policy_document.pipeline_boundary.statement : { Sid = s.sid, Effect = s.effect, Action = tolist(s.actions), Resource = tolist(s.resources) }]
    }), "/\\s/", "")) <= 6144 - 4000
    error_message = "the pipeline boundary is small (IAM's limit is 6,144 characters)"
  }

  # zuz-deploy cannot edit it: the guard policy names it, and guard.sh refuses a plan that changes it.
  assert {
    condition     = contains(local.boundary_policy_arns, aws_iam_policy.pipeline_boundary.arn) && contains(split("\n", file("modules/prod-pipeline/scripts/guard.sh")), "  aws_iam_policy.pipeline_boundary")
    error_message = "zuz-prod-pipeline-boundary is in zuz-prod-boundary-guard's policy list and in guard.sh's guarded list"
  }

  assert {
    condition     = length(output.pipeline_boundary_statements) == 3
    error_message = "the pipeline boundary exposes its three statements for the probes"
  }
}

# The four roles' grants (module output role_grants), planned with the module's own variables and the names this file's mock gives it.
run "pipeline_role_grants" {
  command = plan

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    shared_region                  = "us-east-1"
    shared_account_id              = "222222222222"
    artifact_bucket_arn            = "arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333"
    artifact_kms_key_arn           = "arn:aws:kms:il-central-1:333333333333:key/00000000-0000-0000-0000-000000000001"
    terraform_vars_parameter_arn   = "arn:aws:ssm:il-central-1:333333333333:parameter/zuz/prod/pipeline/terraform-vars"
    pager_endpoint_parameter_arn   = "arn:aws:ssm:il-central-1:333333333333:parameter/zuz/prod/pipeline/pager-endpoint"
    github_token_secret_arn        = "arn:aws:secretsmanager:il-central-1:333333333333:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
    codeconnections_connection_arn = "arn:aws:codeconnections:il-central-1:333333333333:connection/00000000-0000-0000-0000-000000000002"
    approval_topic_arn             = "arn:aws:sns:il-central-1:333333333333:zuz-prod-approvals"
    permissions_boundary_arn       = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary"
  }

  assert {
    condition     = toset([for g in output.role_grants : g.role]) == toset(["pipeline", "verify", "deploy", "starter"]) && length(output.role_grants) >= 20
    error_message = "the grants of all four roles are listed (including the approval topic's)"
  }
}

# Every action on every resource the four roles grant is allowed by the pipeline boundary (no Deny of it). The probes are generated from the
# rendered grants, so a new grant is judged without touching this file. Three more probes (denied) show the boundary has teeth.
run "pipeline_boundary_allows_every_grant_of_the_four_roles" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_pipeline_boundary_is_the_ceiling_and_the_iam_denies_without_the_pipeline_guard.pipeline_boundary_statements : {
        Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources
      }]
    })
    probes = merge(
      { for p in flatten([for g in run.pipeline_role_grants.role_grants : [for a in g.actions : [for r in g.resources : { key = "${g.role}/${g.sid == null ? "none" : g.sid}/${a}/${r == null ? "none" : r}", action = a, resource = r, denied = false }]]]) : p.key => p },
      {
        teeth_put_role_policy = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy", denied = true }
        teeth_create_role     = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-anything", denied = true }
        teeth_assume_deploy   = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-deploy", denied = true }
      },
    )
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every grant is allowed by the boundary and the three IAM probes are denied (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == 3 + length(distinct(flatten([for g in run.pipeline_role_grants.role_grants : [for a in g.actions : [for r in g.resources : "${g.role}/${g.sid == null ? "none" : g.sid}/${a}/${r == null ? "none" : r}"]]])))
    error_message = "every grant became a probe"
  }
}

# Broken: a grant of an IAM write on one of the roles is caught (the boundary denies it).
run "pipeline_boundary_broken_a_role_granted_an_iam_write" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_pipeline_boundary_is_the_ceiling_and_the_iam_denies_without_the_pipeline_guard.pipeline_boundary_statements : {
        Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources
      }]
    })
    probes = merge(
      { for p in flatten([for g in run.pipeline_role_grants.role_grants : [for a in g.actions : [for r in g.resources : { key = "${g.role}/${g.sid == null ? "none" : g.sid}/${a}/${r == null ? "none" : r}", action = a, resource = r, denied = false }]]]) : p.key => p },
      { added_grant_iam_put_role_policy = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy", denied = false } },
    )
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["added_grant_iam_put_role_policy"])
    error_message = "exactly the added IAM write is caught (got: ${join(", ", output.mismatches)})"
  }
}

# Broken (the card's original design): zuz-prod-boundary itself on these roles. Its pipeline guard denies starting the pipeline, running its
# builds and writing the artifact bucket, which the starter, the pipeline service role and the verify build do: the pipeline would stop.
run "pipeline_boundary_broken_zuz_prod_boundary_would_deny_the_pipelines_own_grants" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document
    # The module's ARNs carry the mock region il-central-1; envs/prod's guard is written for its own region, eu-west-1.
    probes = { for p in flatten([for g in run.pipeline_role_grants.role_grants : [for a in g.actions : [for r in g.resources : { key = "${g.role}/${g.sid == null ? "none" : g.sid}/${a}/${r == null ? "none" : r}", action = a, resource = replace(r, "il-central-1", "eu-west-1"), denied = false }]]]) : p.key => p }
  }

  assert {
    condition = alltrue([for k in [
      "starter/StartPipeline/codepipeline:StartPipelineExecution/arn:aws:codepipeline:il-central-1:333333333333:zuz-prod-release",
      "pipeline/Builds/codebuild:StartBuild/arn:aws:codebuild:il-central-1:333333333333:project/zuz-prod-verify",
      "pipeline/ArtifactObjects/s3:PutObject/arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333/*",
      "verify/ArtifactObjects/s3:PutObject/arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333/*",
    ] : contains(output.mismatches, k)])
    error_message = "zuz-prod-boundary (codepipeline, codebuild and s3 are outside its allow-list) would deny the starter's StartPipelineExecution, the pipeline role's StartBuild and the artifact writes (got: ${join(", ", output.mismatches)})"
  }
}

# ---- the service roles' boundary (T-1401) -----------------------------------------------------------------------------------------
# zuz-prod-backup (AWS Backup: ec2, dynamodb, rds, awsbackup:* snapshot names, the copy into the shared vault) and the RDS Enhanced Monitoring
# role (the account-wide RDSOSMetrics log group) would break under zuz-prod-boundary's allow-list and fences. They carry
# zuz-prod-service-role-boundary: the same ceiling and IAM denies as the pipeline's boundary (the same two locals), and nothing else.

run "the_service_role_boundary_is_the_ceiling_and_the_iam_denies" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = aws_iam_policy.service_role_boundary.name == "zuz-prod-service-role-boundary" && aws_iam_policy.service_role_boundary.policy == data.aws_iam_policy_document.service_role_boundary.json && output.service_role_boundary_arn == "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"
    error_message = "the service-role boundary is the managed policy zuz-prod-service-role-boundary, carrying the document asserted below, and its ARN is an output"
  }

  assert {
    condition     = toset([for s in data.aws_iam_policy_document.service_role_boundary.statement : s.sid]) == toset(concat(["Ceiling", "DenyIamWrites", "DenyDeployRoles", "DenyBreakGlassAlarm"], [for s in local.pipeline_guard_statements : s.Sid])) && length(data.aws_iam_policy_document.service_role_boundary.statement) == 4 + length(local.pipeline_guard_statements)
    error_message = "exactly Ceiling, DenyIamWrites, DenyDeployRoles, DenyBreakGlassAlarm and the pipeline guard's statements: no allow-list, no fence, nothing the service roles need is refused"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.service_role_boundary.statement : s if s.effect == "Allow"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.service_role_boundary.statement :
      toset(s.actions) == toset(["*"]) && toset(s.resources) == toset(["*"]) && length(s.condition) == 0 && s.not_actions == null && s.not_resources == null
      if s.effect == "Allow"
    ])
    error_message = "one Allow of * on *, no conditions: a ceiling that grants nothing"
  }

  # The IAM denies are zuz-prod-boundary's and the pipeline boundary's own (one local each).
  assert {
    condition = alltrue([
      for sid in ["DenyIamWrites", "DenyDeployRoles"] : alltrue([
        for a in ["effect", "actions", "resources"] :
        jsonencode(one([for s in data.aws_iam_policy_document.service_role_boundary.statement : s[a] if s.sid == sid])) == jsonencode(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s[a] if s.sid == sid])) &&
        jsonencode(one([for s in data.aws_iam_policy_document.service_role_boundary.statement : s[a] if s.sid == sid])) == jsonencode(one([for s in data.aws_iam_policy_document.pipeline_boundary.statement : s[a] if s.sid == sid]))
      ])
    ]) && length(regexall("iam:Create\\*", file("envs/prod/main.tf"))) == 1
    error_message = "the service-role boundary's DenyIamWrites and DenyDeployRoles equal zuz-prod-boundary's and the pipeline boundary's (shared locals, the text is written once)"
  }

  # T-1405 review: zuz-prod-backup had the alarm and pipeline-guard denies under T-1314; AWS Backup's managed restore policy is broad, so the
  # service-role boundary keeps them, the very same statements (the same locals) as zuz-prod-boundary renders.
  assert {
    condition = alltrue([
      for a in ["effect", "actions", "resources", "condition"] :
      jsonencode([for s in data.aws_iam_policy_document.service_role_boundary.statement : s[a] if s.sid == "DenyBreakGlassAlarm"]) == jsonencode([for s in data.aws_iam_policy_document.deploy_boundary.statement : s[a] if s.sid == "DenyBreakGlassAlarm"])
    ])
    error_message = "the service-role boundary's DenyBreakGlassAlarm equals zuz-prod-boundary's (shared locals)"
  }

  # T-1406: every statement of the pipeline guard, as zuz-deploy carries it (the policy zuz-prod-pipeline-guard renders), is in the service-role
  # boundary once, with the same effect, actions, resources and condition. The comparison is whole, not two named statements.
  assert {
    condition = length(jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement) == length(local.pipeline_guard_statements) && alltrue([
      for g in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : (
        length([for s in data.aws_iam_policy_document.service_role_boundary.statement : s if s.sid == g.Sid]) == 1 &&
        alltrue([
          for s in [one([for s in data.aws_iam_policy_document.service_role_boundary.statement : s if s.sid == g.Sid])] : (
            s.effect == g.Effect &&
            toset(s.actions) == toset(flatten([g.Action])) &&
            toset(s.resources) == toset(flatten([g.Resource])) &&
            jsonencode({ for t in distinct([for c in s.condition : c.test]) : t => merge([for c in s.condition : { (c.variable) = tolist(c.values) } if c.test == t]...) }) == jsonencode(try(g.Condition, {}))
          )
        ])
      )
    ])
    error_message = "every statement of zuz-prod-pipeline-guard is in the service-role boundary, once, with the same effect, actions, resources and condition"
  }

  assert {
    condition = length(replace(jsonencode({
      Version = "2012-10-17"
      Statement = [for s in data.aws_iam_policy_document.service_role_boundary.statement : merge(
        { Sid = s.sid, Effect = s.effect, Action = tolist(s.actions), Resource = tolist(s.resources) },
        length(s.condition) == 0 ? {} : { Condition = { for c in s.condition : c.test => { (c.variable) = tolist(c.values) } } },
      )]
    }), "/\\s/", "")) <= 6144 - 400
    error_message = "the service-role boundary fits the 6,144-character managed-policy cap with 400 characters to spare (T-1314's margin; rendered without white space, about 5,160 today)"
  }

  assert {
    condition     = contains(local.boundary_policy_arns, aws_iam_policy.service_role_boundary.arn) && contains(split("\n", file("modules/prod-pipeline/scripts/guard.sh")), "  aws_iam_policy.service_role_boundary") && length(local.boundary_policy_arns) == 4
    error_message = "zuz-prod-service-role-boundary is in zuz-prod-boundary-guard's policy list (boundary_policy_arns) and in guard.sh's guarded list"
  }

  assert {
    condition     = length(output.service_role_boundary_statements) == 4 + length(local.pipeline_guard_statements)
    error_message = "the service-role boundary exposes its statements for the probes"
  }
}

# The service roles' probes pass under their boundary.
run "service_role_boundary_allows_what_backup_and_monitoring_do" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling = true
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.service_role_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "GuardAndApproverPolicyDetach"]
    })
    # What backup and monitoring do, plus the pipeline and alarm probes (denied) and the runtime stay-open probes of zuz-prod-boundary's set.
    probes = merge(var.service_probes, var.service_guard_probes)
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every backup and monitoring probe is allowed; the IAM, pipeline-guard and alarm probes are denied (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == length(var.service_probes) + length(var.service_guard_probes)
    error_message = "the service probe set and the guard probe set are the ones this file lists"
  }
}

# Broken: a service-role boundary without the pipeline guard and the alarm deny lets a backup job's role touch the pipeline and the alarm.
run "service_role_boundary_broken_without_the_pipeline_guard" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling = true
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.service_role_boundary_statements : {
        Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources
      } if contains(["Ceiling", "DenyIamWrites", "DenyDeployRoles"], s.sid)]
    })
    probes = merge(var.service_probes, var.service_guard_probes)
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.service_guard_probes : k if p.denied && !startswith(k, "iam_") && k != "assume_break_glass"]))
    error_message = "exactly the pipeline guard's and the alarm's probes are let through (got: ${join(", ", output.mismatches)})"
  }
}

# Broken: the pipeline guard without the alarm deny lets it through the alarm rules alone.
run "service_role_boundary_broken_without_the_break_glass_alarm" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling = true
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.service_role_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "DenyBreakGlassAlarm" && s.sid != "GuardAndApproverPolicyDetach"]
    })
    probes = merge(var.service_probes, var.service_guard_probes)
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["alarm_rule_delete", "alarm_rule_retarget"])
    error_message = "exactly the alarm probes are let through (got: ${join(", ", output.mismatches)})"
  }
}

# Broken: the backup role (and the monitoring role) on zuz-prod-boundary. Every probe they need is refused: the allow-list has no backup, ec2,
# dynamodb or rds, and the log fence refuses the account-wide RDSOSMetrics group.
run "service_role_broken_on_zuz_prod_boundary" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document
    probes      = var.service_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.service_probes : k if !p.denied]))
    error_message = "exactly the nine probes the service roles need are refused (the three teeth probes are denied by IAM denies anyway) (got: ${join(", ", output.mismatches)})"
  }
}

# ---- every role carries it ---------------------------------------------------------------------------------------------------

run "every_prod_role_but_the_guarded_two_is_bounded" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition = alltrue(flatten([
      for m in concat(
        [module.network, module.migrate, module.admin, module.console],
        values(module.api), values(module.jit), values(module.worker),
      ) : [for b in values(m.iam_role_permissions_boundaries) : b == aws_iam_policy.deploy_boundary.arn]
    ]))
    error_message = "every module role but RDS monitoring (ecs-service execution and task, migrate execution, flow logs) carries zuz-prod-boundary"
  }

  assert {
    condition     = module.rds.iam_role_permissions_boundaries == { monitoring = aws_iam_policy.service_role_boundary.arn } && aws_iam_policy.service_role_boundary.arn != aws_iam_policy.deploy_boundary.arn
    error_message = "the RDS Enhanced Monitoring role carries zuz-prod-service-role-boundary (it writes the account-wide RDSOSMetrics log group, outside zuz-prod-boundary's log fence), and no other"
  }

  assert {
    condition = length(flatten([
      for m in concat(
        [module.network, module.rds, module.migrate, module.admin, module.console],
        values(module.api), values(module.jit), values(module.worker),
      ) : keys(m.iam_role_permissions_boundaries)
    ])) == 3 + 2 * 2 + 3 * 2 * 2
    error_message = "the assertion covers every module role: flow, monitoring, migrate execution, and two per service (two markets)"
  }

  assert {
    condition     = aws_iam_role.backup.name == "zuz-prod-backup" && aws_iam_role.backup.permissions_boundary == aws_iam_policy.service_role_boundary.arn
    error_message = "the backup role carries zuz-prod-service-role-boundary, not zuz-prod-boundary (AWS Backup uses ec2, dynamodb, rds and the awsbackup:* names, which the allow-list and fences refuse)"
  }

  assert {
    condition     = aws_iam_role.deploy.permissions_boundary == null && aws_iam_role.break_glass[0].permissions_boundary == null && aws_iam_role.break_glass[0].name == "zuz-break-glass"
    error_message = "zuz-deploy and zuz-break-glass carry no boundary: the explicit denies guard them, an operator changes them, and break-glass is administration by design (T-1297)"
  }

  # The two roles the guard policy names are the real ones: the backup role's name, and RDS monitoring's (modules/rds names it from var.name).
  assert {
    condition     = local.service_role_arns == ["arn:aws:iam::333333333333:role/${aws_iam_role.backup.name}", "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring"] && length(regexall("name\\s+= \"\\$\\{var.name\\}-rds-monitoring\"", file("modules/rds/main.tf"))) == 1 && length(regexall("(?m)^module \"rds\" \\{[^\n]*\n(?:(?:  [^\n]*)?\n)*?  name\\s+= local.name", file("envs/prod/main.tf"))) == 1
    error_message = "local.service_role_arns names zuz-prod-backup and zuz-prod-rds-monitoring (modules/rds: $${var.name}-rds-monitoring, called with name = local.name)"
  }

  # A role added to this root without a decision about the boundary would be unbounded: the root creates exactly these three of its own.
  assert {
    condition     = aws_iam_role.deploy.name == "zuz-deploy" && length(regexall("(?m)^resource \"aws_iam_role\" \"", file("envs/prod/main.tf"))) == 3 && length(regexall("(?m)^resource \"aws_iam_role\" \"(backup|deploy|break_glass)\" ", file("envs/prod/main.tf"))) == 3
    error_message = "envs/prod/main.tf creates exactly three roles itself (backup, deploy, break_glass); a new one needs a boundary decision here"
  }

  # Every call of a module that creates roles names the boundary (a call without it fails here, whatever the module's default); rds names the
  # service-role boundary, the others zuz-prod-boundary.
  assert {
    condition = aws_iam_role.deploy.name == "zuz-deploy" && length(regexall("(?s)\nmodule \"rds\" \\{[^\n]*\n(?:(?:  [^\n]*)?\n)*?  permissions_boundary_arn\\s+= aws_iam_policy.service_role_boundary.arn", file("envs/prod/main.tf"))) == 1 && alltrue([
      for name in ["network", "migrate", "api", "jit", "worker", "admin", "console"] :
      length(regexall("(?s)\nmodule \"${name}\" \\{[^\n]*\n(?:(?:  [^\n]*)?\n)*?  permissions_boundary_arn\\s+= aws_iam_policy.deploy_boundary.arn", file("envs/prod/main.tf"))) == 1
    ])
    error_message = "every module call that creates roles sets permissions_boundary_arn: rds to aws_iam_policy.service_role_boundary.arn; network, migrate, api, jit, worker, admin and console to aws_iam_policy.deploy_boundary.arn"
  }
}

# ---- zuz-deploy ---------------------------------------------------------------------------------------------------------------

run "zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = aws_iam_policy.deploy_boundary_guard.name == "zuz-prod-boundary-guard" && aws_iam_policy.deploy_boundary_guard.policy == data.aws_iam_policy_document.deploy_boundary_guard.json && aws_iam_role_policy_attachment.deploy_boundary_guard.role == "zuz-deploy" && aws_iam_role_policy_attachment.deploy_boundary_guard.policy_arn == aws_iam_policy.deploy_boundary_guard.arn
    error_message = "zuz-deploy carries the managed policy zuz-prod-boundary-guard"
  }

  assert {
    condition = toset([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.sid]) == toset([
      "DenyUnboundedRoles", "DenyUnboundedServiceRoles", "DenyServiceRoleChanges", "DenyBoundaryRemoval", "DenyBoundaryPolicies", "ReadBoundaryPolicies",
    ])
    error_message = "the guard policy holds exactly DenyUnboundedRoles, DenyUnboundedServiceRoles, DenyServiceRoleChanges, DenyBoundaryRemoval, DenyBoundaryPolicies and ReadBoundaryPolicies"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "DenyUnboundedRoles"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyUnboundedRoles"
      ])) == toset([
      "iam:CreateRole", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PutRolePermissionsBoundary",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.not_resources if s.sid == "DenyUnboundedRoles"
        ])) == toset(["arn:aws:iam::333333333333:role/zuz-prod-backup", "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring"]) && try(length(one([
          for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyUnboundedRoles"
    ])), 0) == 0
    error_message = "DenyUnboundedRoles covers creating a role, changing its policies and setting its boundary, on every role but the two service roles (NotResource)"
  }

  # The two service roles: the same six actions, their boundary required (zuz-prod-service-role-boundary), and no change of trust, policy, boundary or tags.
  assert {
    condition = toset(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyUnboundedServiceRoles"])) == toset(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyUnboundedRoles"])) && toset(one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyUnboundedServiceRoles"
      ])) == toset(local.service_role_arns) && alltrue([
      for c in one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyUnboundedServiceRoles"]) :
      c.test == "StringNotEquals" && c.variable == "iam:PermissionsBoundary" && toset(c.values) == toset([aws_iam_policy.service_role_boundary.arn])
    ]) && length(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyUnboundedServiceRoles"])) == 1
    error_message = "DenyUnboundedServiceRoles: the two service roles need exactly zuz-prod-service-role-boundary (and zuz-prod-boundary is refused on them, the service-role boundary refused on every other role)"
  }

  assert {
    condition = one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.effect if s.sid == "DenyServiceRoleChanges"]) == "Deny" && toset(one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyServiceRoleChanges"
      ])) == toset([
      "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:DeleteRolePolicy",
      "iam:PutRolePermissionsBoundary", "iam:TagRole", "iam:UntagRole", "iam:DeleteRole",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyServiceRoleChanges"
    ])) == toset(local.service_role_arns) && length(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyServiceRoleChanges"])) == 0
    error_message = "DenyServiceRoleChanges: no re-trust, policy, boundary or tag change on the two service roles, unconditionally"
  }

  assert {
    condition = length(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyUnboundedRoles"])) == 1 && alltrue([
      for c in one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyUnboundedRoles"]) :
      c.test == "StringNotEquals" && c.variable == "iam:PermissionsBoundary" && toset(c.values) == toset([aws_iam_policy.deploy_boundary.arn])
    ])
    error_message = "DenyUnboundedRoles applies unless iam:PermissionsBoundary is exactly zuz-prod-boundary (a role without one lacks the key, so it applies)"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "DenyBoundaryRemoval"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyBoundaryRemoval"
        ])) == toset(["iam:DeleteRolePermissionsBoundary"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyBoundaryRemoval"
        ])) == toset(["arn:aws:iam::333333333333:role/zuz-*"]) && length(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyBoundaryRemoval"
    ])) == 0
    error_message = "DenyBoundaryRemoval: no zuz-* role may lose its boundary"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "DenyBoundaryPolicies"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyBoundaryPolicies"
      ])) == toset([
      "iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:TagPolicy", "iam:UntagPolicy",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyBoundaryPolicies"
    ])) == toset(["arn:aws:iam::333333333333:policy/zuz-prod-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard"])
    error_message = "DenyBoundaryPolicies: zuz-deploy may not change or delete any of the three boundaries (T-1315 adds the pipeline's, T-1401 the service roles') or this guard policy"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "ReadBoundaryPolicies"
      ]).effect == "Allow" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "ReadBoundaryPolicies"
        ])) == toset(["iam:GetPolicy", "iam:GetPolicyVersion", "iam:ListPolicyVersions", "iam:ListPolicyTags"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "ReadBoundaryPolicies"
    ])) == toset(["arn:aws:iam::333333333333:policy/zuz-prod-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard"])
    error_message = "ReadBoundaryPolicies lets the refresh read the four policies, and only them"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.effect == "Allow"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.sid == "ReadBoundaryPolicies" && alltrue([for a in s.actions : startswith(a, "iam:Get") || startswith(a, "iam:List")]) if s.effect == "Allow"
    ])
    error_message = "ReadBoundaryPolicies is the only Allow of the guard policy, and it grants only iam:Get* and iam:List* actions"
  }

  # iam:UpdateAssumeRolePolicy is deliberately not under DenyUnboundedRoles (see the comment in main.tf and the probe). Every zuz-* role that
  # carries no boundary is covered by name instead: zuz-deploy and zuz-break-glass by DenyGuardedRoles (this root), zuz-prod-pipeline* by the
  # pipeline guard's PipelineRoles (envs/prod-pipeline's roles, T-1315 bounds them).
  assert {
    condition = !contains(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyUnboundedRoles"]), "iam:UpdateAssumeRolePolicy") && alltrue([
      for r in [aws_iam_role.deploy.name, aws_iam_role.break_glass[0].name] :
      contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "DenyGuardedRoles"]), "arn:aws:iam::333333333333:role/${r}")
      ]) && contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyGuardedRoles"]), "iam:UpdateAssumeRolePolicy") && contains(
      flatten([for g in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : g.Action if g.Sid == "PipelineRoles"]), "iam:UpdateAssumeRolePolicy"
      ) && contains(flatten([for g in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : g.Resource if g.Sid == "PipelineRoles"]), "arn:aws:iam::333333333333:role/zuz-prod-pipeline*") && contains(
      one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyServiceRoleChanges"]), "iam:UpdateAssumeRolePolicy"
    )
    error_message = "every role with a boundary of its own or none (zuz-deploy, zuz-break-glass, zuz-prod-pipeline*, the two service roles) is covered by a name-based deny of iam:UpdateAssumeRolePolicy, which is why DenyUnboundedRoles does not carry it"
  }

  # The guard policy's size, white space not counted (the evaluator measures the rendering below too).
  assert {
    condition = length(replace(jsonencode({
      Version = "2012-10-17"
      Statement = [for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : merge(
        { Sid = s.sid, Effect = s.effect, Action = tolist(s.actions), Resource = tolist(s.resources) },
        length(s.condition) == 0 ? {} : { Condition = { for c in s.condition : c.test => { (c.variable) = tolist(c.values) } } },
      )]
    }), "/\\s/", "")) <= 6144 - 1500
    error_message = "zuz-prod-boundary-guard stays under IAM's 6,144-character managed-policy limit with 1,500 to spare"
  }

  # zuz-deploy has PowerUserAccess and the three fences as managed policies today; this makes five, and a role holds at most ten.
  assert {
    condition     = aws_iam_role.deploy.name == "zuz-deploy" && length(regexall("resource \"aws_iam_role_policy_attachment\" \"deploy_[a-z_]+\" \\{[^}]*role\\s+= aws_iam_role.deploy.name", file("envs/prod/main.tf"))) == 5
    error_message = "zuz-deploy has five attached managed policies (PowerUserAccess, the tag, service and send fences, and the boundary guard); the limit is ten, the tests keep it at eight or fewer"
  }

  # zuz-iam-scope's DenyGuardedRoles refuses zuz-deploy any attach, detach or inline-policy change on itself: it cannot drop the guard policy.
  assert {
    condition = alltrue([
      for a in ["iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary", "iam:UpdateAssumeRolePolicy"] :
      contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyGuardedRoles"]), a)
      ]) && one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.effect if s.sid == "DenyGuardedRoles"]) == "Deny" && contains(
      one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "DenyGuardedRoles"]), "arn:aws:iam::333333333333:role/zuz-deploy"
    ) && length(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.condition if s.sid == "DenyGuardedRoles"])) == 0
    error_message = "DenyGuardedRoles (zuz-iam-scope) unconditionally denies zuz-deploy attaching or detaching a policy on itself, so it cannot detach zuz-prod-boundary-guard"
  }

  # The Terraform shape: the boundary and its guard are resources the operator applies; nothing grants zuz-deploy iam:CreatePolicy.
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.deploy_iam.statement : !anytrue([for a in coalesce(s.actions, []) : a == "iam:CreatePolicy" || a == "iam:*"]) if s.effect == "Allow"
    ])
    error_message = "zuz-iam-scope grants no iam:CreatePolicy: the two policies are created and changed by an operator apply only"
  }

  # The statements for the evaluator runs below.
  assert {
    condition     = length(output.deploy_boundary_guard_statements) == 6
    error_message = "the guard policy exposes its six statements for the probes"
  }
}

# ---- the model: the guard policy's rendering against probes, then broken versions ---------------------------------------------

run "guard_model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources })),
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      )]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == length(var.guard_probes)
    error_message = "every guard probe was judged (${length(var.guard_probes)})"
  }
}

# The card's worry: a DenyUnboundedRoles written with StringNotEqualsIfExists. IAM treats a missing key as true for IfExists, so the deny
# still applies to a role with no boundary; the model agrees (this pins the behaviour, and fails if the policy is ever rewritten in a form
# that lets an unbounded role through).
run "guard_model_stringnotequalsifexists_still_denies_a_role_with_no_boundary" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources })),
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : "${c.test}IfExists" => { (c.variable) = c.values } } },
      )]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "the IfExists form denies the same probes (wrong: ${join(", ", output.mismatches)})"
  }
}

# A DenyUnboundedRoles that tests only for a missing boundary (Null) lets a role with some other boundary through.
run "guard_model_broken_null_only_lets_a_role_with_another_boundary_through" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources })),
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { Null = { "iam:PermissionsBoundary" = ["true"] } } },
      )]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.guard_probes : k if strcontains(k, "other_boundary") && p.denied]))
    error_message = "exactly the probes that name another boundary are let through (got: ${join(", ", output.mismatches)})"
  }
}

# A guard whose DenyUnboundedRoles lacks the condition denies every zuz-* role change, a bounded one too: the bounded probes catch it.
run "guard_model_broken_without_the_condition_refuses_bounded_roles" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources }))]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.guard_probes : k if strcontains(k, "_bounded_") && !p.denied]))
    error_message = "exactly the probes of bounded roles are refused (got: ${join(", ", output.mismatches)})"
  }
}

# A guard without the boundary-policy statement leaves the boundary open to a new default version.
run "guard_model_broken_without_the_policy_statement_lets_the_boundary_change" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources })),
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "DenyBoundaryPolicies"]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = length(output.mismatches) == 15 && alltrue([for m in output.mismatches : startswith(m, "policy_") || startswith(m, "pipeline_boundary_") || startswith(m, "service_boundary_")])
    error_message = "exactly the six policy-change probes, the five on the pipeline boundary and the four on the service-role boundary are let through (got: ${join(", ", output.mismatches)})"
  }
}

# A guard without DenyServiceRoleChanges lets zuz-deploy retrust a service role (so another principal could use it), re-policy, re-bound or re-tag it.
run "guard_model_broken_without_the_service_role_changes_statement" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources })),
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "DenyServiceRoleChanges"]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.guard_probes : k if startswith(k, "service_role_") && p.denied]))
    error_message = "exactly the service-role change probes (retrust, policy, attach, detach, boundary, tag, untag, delete) are let through (got: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = length(output.mismatches) == 11
    error_message = "eleven service-role change probes exist and all are caught (got ${length(output.mismatches)})"
  }
}

# A guard whose DenyUnboundedRoles still names zuz-* (not NotResource) refuses the service roles their own boundary: the probe of a service role
# created with zuz-prod-service-role-boundary is refused (the exemption is the whole point).
run "guard_model_broken_unbounded_roles_without_the_service_role_exemption" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.sid == "DenyUnboundedRoles" ? ["arn:aws:iam::333333333333:role/zuz-*"] : try(s.resources, ["*"]) },
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      )]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = contains(output.mismatches, "create_role_service_role_bounded_allowed")
    error_message = "a guard without the exemption refuses a service role created with its own boundary (got: ${join(", ", output.mismatches)})"
  }
}

# ---- the model: the boundary's rendering against probes -----------------------------------------------------------------------------
# The evaluator runs with its Allow ceiling on: an action no Allow statement covers (outside the allow-list) counts as denied.
# GuardAndApproverPolicyDetach (the pipeline guard's ArnEquals statement on policy detaches) is not in the boundary: iam is outside the list.

run "boundary_model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document
    probes      = var.boundary_probes
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == length(var.boundary_probes) && alltrue([for k in ["route53_change_records", "sqs_send"] : contains(output.refused_by[k], "(no Allow)")])
    error_message = "every probe was judged, and the Route 53 and SQS probes are refused by the ceiling (no Allow covers them)"
  }
}

# The probe verdicts, one by one, for the statements that carry them (a probe refused by the right statement, not by luck).
run "boundary_model_refuses_by_the_expected_statement" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document
    probes      = var.boundary_probes
  }

  assert {
    condition = alltrue([
      for k, sid in {
        artifact_key_disable            = "ArtifactKey"
        artifact_key_alias_delete       = "DenyPipelineData"
        github_secret_put               = "DenyPipelineData"
        kms_decrypt_untagged_key        = "TagKms"
        kms_decrypt_key_of_other_tag    = "TagKms"
        secret_legacy_read              = "LegacySecrets"
        rds_master_secret_put_policy    = "RdsSecretsReadOnly"
        rds_master_secret_delete        = "RdsSecretsReadOnly"
        rds_master_secret_rotate        = "RdsSecretsReadOnly"
        logs_legacy_lambda_group_delete = "LegacyLogs"
        logs_legacy_other_group_write   = "LegacyLogs"
        ses_send_legacy_identity        = "SendFenceAll"
        ses_manage_shared_identity      = "SendFenceManage"
        sms_release_shared_number       = "SendFenceManage"
        sms_send_legacy_pool            = "SendFenceAll"
        alarm_rule_delete               = "DenyBreakGlassAlarm"
        iam_inline_star_policy          = "DenyIamWrites"
        iam_passrole_deploy             = "DenyDeployRoles"
      } : contains(output.refused_by[k], sid)
    ])
    error_message = "each probe is refused by the statement meant for it"
  }
}

# Every action and resource of the pipeline guard (the list zuz-prod-pipeline-guard renders), as a probe generated from that list: the boundary
# refuses it, by a Deny or by the ceiling (the guard's other services are outside the allow-list). This replaces the statement-by-statement
# equality of T-1314: the boundary no longer copies the guard, it need only refuse the same requests.
run "boundary_refuses_every_probe_the_pipeline_guard_refuses" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document
    probes = { for p in flatten([
      for g in run.the_boundary_is_an_allow_list_with_denies_and_fences.pipeline_guard_statements : [
        for a in flatten([g.Action]) : [
          for r in flatten([g.Resource]) : {
            key      = "${g.Sid}/${a}/${r}"
            action   = replace(a, "*", "")
            resource = replace(replace(r, "*", "x"), "?", "A")
            denied   = true
            context  = merge({ "aws:ResourceTag/Project" = ["zuz"] }, try(g.Condition["ForAnyValue:StringEquals"], {}))
          }
        ]
      ] if g.Sid != "GuardAndApproverPolicyDetach"
    ]) : p.key => p }
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "the boundary refuses everything the pipeline guard refuses (let through: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count > 100
    error_message = "the pipeline guard's actions and resources became probes (got ${output.probe_count})"
  }
}

# Broken: a boundary without DenyPipelineData lets a bounded role overwrite the GitHub token secret and delete or repoint the artifact key's alias (the
# parameters and the bucket are outside the allow-list, so the ceiling still refuses those). SecretWrites (T-2186) is a second line for the secret, so it is dropped too.
run "boundary_model_broken_without_deny_pipeline_data" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in jsondecode(run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document).Statement : s if !contains(["DenyPipelineData", "SecretWrites"], s.Sid)] })
    probes = { for p in flatten([
      for g in run.the_boundary_is_an_allow_list_with_denies_and_fences.pipeline_guard_statements : [
        for a in flatten([g.Action]) : [
          for r in flatten([g.Resource]) : {
            key      = "${g.Sid}/${a}/${r}"
            action   = replace(a, "*", "")
            resource = replace(replace(r, "*", "x"), "?", "A")
            denied   = true
            context  = merge({ "aws:ResourceTag/Project" = ["zuz"] }, try(g.Condition["ForAnyValue:StringEquals"], {}))
          }
        ]
      ] if g.Sid != "GuardAndApproverPolicyDetach"
    ]) : p.key => p }
  }

  assert {
    condition     = length(output.mismatches) == 7 && alltrue([for m in output.mismatches : startswith(m, "GitHubTokenSecret/") || startswith(m, "ArtifactKeyAlias/")])
    error_message = "exactly the five secret writes and the two alias changes are let through (got: ${join(", ", output.mismatches)})"
  }
}

# Broken: without ArtifactKey a bounded role can disable the artifact key, replace its policy or schedule its deletion.
run "boundary_model_broken_without_the_artifact_key_statement" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in jsondecode(run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document).Statement : s if s.Sid != "ArtifactKey"] })
    probes = { for p in flatten([
      for g in run.the_boundary_is_an_allow_list_with_denies_and_fences.pipeline_guard_statements : [
        for a in flatten([g.Action]) : [
          for r in flatten([g.Resource]) : {
            key      = "${g.Sid}/${a}/${r}"
            action   = replace(a, "*", "")
            resource = replace(replace(r, "*", "x"), "?", "A")
            denied   = true
            context  = merge({ "aws:ResourceTag/Project" = ["zuz"] }, try(g.Condition["ForAnyValue:StringEquals"], {}))
          }
        ]
      ] if g.Sid != "GuardAndApproverPolicyDetach"
    ]) : p.key => p }
  }

  assert {
    condition     = length(output.mismatches) == 3 && alltrue([for m in output.mismatches : startswith(m, "ArtifactKey/")])
    error_message = "exactly the three key actions are let through (got: ${join(", ", output.mismatches)})"
  }
}

# Broken: a boundary without the break-glass alarm deny is still safe (events is outside the allow-list), so the ceiling refuses the probes anyway;
# the deny is kept as a second line, and this pins that the ceiling is what holds.
run "boundary_model_alarm_deny_is_a_second_line" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in jsondecode(run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document).Statement : s if s.Sid != "DenyBreakGlassAlarm"] })
    probes      = var.boundary_probes
  }

  assert {
    condition     = length(output.mismatches) == 0 && contains(output.refused_by["alarm_rule_delete"], "(no Allow)")
    error_message = "without DenyBreakGlassAlarm the ceiling still refuses the alarm probes (got: ${join(", ", output.mismatches)})"
  }
}

# Broken: a boundary whose ArtifactKey statement lost its alias condition would deny key changes on every tagged key in the account: the probe of
# another tagged key catches it.
run "boundary_model_broken_key_deny_without_the_alias_condition" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in jsondecode(run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document).Statement : { for k, v in s : k => v if !(s.Sid == "ArtifactKey" && k == "Condition") }] })
    probes      = var.boundary_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["other_tagged_key_disable_stays"])
    error_message = "exactly the probe of another tagged key is refused (got: ${join(", ", output.mismatches)})"
  }
}

# Broken: logs dropped from the allow-list. The execution roles' managed policy and the flow-log role write logs: their probes are refused.
run "boundary_model_broken_logs_dropped_from_the_list" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in jsondecode(run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document).Statement : merge(s, s.Sid == "Ceiling" ? { Action = [for a in s.Action : a if a != "logs:*"] } : {})] })
    probes      = merge(var.ecs_execution_managed_probes, { flow_logs_write = { action = "logs:PutLogEvents", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:/zuz/zuz-prod/vpc-flow-logs:log-stream:eni-0", denied = false } })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["flow_logs_write", "logs_create_stream", "logs_put_events", "migrate_logs_put_events"])
    error_message = "every log probe is refused without logs in the list (got: ${join(", ", output.mismatches)})"
  }
}

# Broken: /aws/* added to the log-group pattern lets a bounded role into the AWS-created groups of legacy systems (Lambda, RDS).
run "boundary_model_broken_log_pattern_of_aws" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in jsondecode(run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document).Statement : merge(s, s.Sid == "LegacyLogs" ? { NotResource = concat(s.NotResource, ["arn:aws:logs:*:333333333333:log-group:/aws/*"]) } : {})] })
    probes      = var.boundary_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["logs_legacy_lambda_group_delete", "logs_legacy_rds_group_read"])
    error_message = "exactly the two legacy /aws/ log-group probes are let through (got: ${join(", ", output.mismatches)})"
  }
}

# Broken: a Ceiling of every action (the old Allow *) lets Route 53, SQS, EC2 and the backup service through.
run "boundary_model_broken_ceiling_of_everything" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in jsondecode(run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document).Statement : merge(s, s.Sid == "Ceiling" ? { Action = ["*"] } : {})] })
    probes      = var.boundary_probes
  }

  assert {
    condition     = alltrue([for k in ["route53_change_records", "sqs_send", "ec2_describe", "backup_copy_moved_to_the_service_role_boundary", "pipeline_read_is_outside_the_list", "other_param_is_outside_the_list"] : contains(output.mismatches, k)])
    error_message = "a ceiling of * lets the services outside the list through (got: ${join(", ", output.mismatches)})"
  }
}

# ---- every runtime role's grant is inside the boundary -----------------------------------------------------------------------------
# The grants are read from the modules' rendered policies (output iam_role_grants), each module planned with prod-shaped inputs, plus the
# managed policy AmazonECSTaskExecutionRolePolicy (var.ecs_execution_managed_probes). Probes carry the Project = zuz tag of ZuZ's keys.

run "grants_of_module_ses_task_policy" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    name                  = "zuz-prod"
    domain                = null
    existing_identity_arn = "arn:aws:ses:il-central-1:333333333333:identity/shared.example"
    sms_resource_arns     = ["arn:aws:sms-voice:eu-west-1:333333333333:phone-number/phone-0123456789abcdef0123456789abcdef", "arn:aws:sms-voice:eu-west-1:333333333333:configuration-set/zuz-prod-sms"]
  }
}

run "grants_of_module_ecs_service" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    name                = "zuz-prod-api-il"
    cluster_arn         = "arn:aws:ecs:eu-west-1:333333333333:cluster/zuz-prod"
    cluster_name        = "zuz-prod"
    vpc_id              = "vpc-00000000000000000"
    subnet_ids          = ["subnet-0000000000000000a", "subnet-0000000000000000b"]
    image               = "222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/api:test"
    log_kms_key_arn     = "arn:aws:kms:eu-west-1:333333333333:key/00000000-0000-0000-0000-000000000003"
    secret_kms_key_arns = ["arn:aws:kms:eu-west-1:333333333333:key/00000000-0000-0000-0000-000000000002"]
    secrets = {
      PGPASSWORD      = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf"
      JWT_SIGNING_KEY = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/jwt-signing-key-AbCdEf"
    }
    task_policy_json = run.grants_of_module_ses_task_policy.task_policy_json
  }

  assert {
    condition     = toset([for g in output.iam_role_grants : g.role]) == toset(["execution", "task"]) && length(output.iam_role_grants) == 4
    error_message = "the execution role's secrets and keys and the task role's two send grants are listed"
  }
}

run "grants_of_module_migrate_task" {
  command = plan

  module {
    source = "./modules/migrate-task"
  }

  variables {
    name                  = "zuz-prod-migrate"
    vpc_id                = "vpc-00000000000000000"
    subnet_ids            = ["subnet-0000000000000000a", "subnet-0000000000000000b"]
    vpc_cidr              = "10.10.0.0/16"
    s3_prefix_list_id     = "pl-6da54004"
    image                 = "222222222222.dkr.ecr.eu-west-1.amazonaws.com/zuz/migrate:test"
    rds_security_group_id = "sg-0000000000000000a"
    rds_address           = "db.test.internal"
    rds_port              = 5432
    database_name         = "club"
    master_secret_arn     = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:rds!db-00000000-0000-0000-0000-000000000000-AbCdEf"
    secrets = {
      DB_APP_PASSWORD = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf"
    }
    rds_kms_key_arn     = "arn:aws:kms:eu-west-1:333333333333:key/00000000-0000-0000-0000-000000000001"
    secret_kms_key_arns = ["arn:aws:kms:eu-west-1:333333333333:key/00000000-0000-0000-0000-000000000002"]
    log_kms_key_arn     = "arn:aws:kms:eu-west-1:333333333333:key/00000000-0000-0000-0000-000000000003"
  }

  assert {
    condition     = length(output.iam_role_grants) == 2
    error_message = "the migrate execution role's secret read and key decrypt are listed"
  }
}

run "grants_of_module_network" {
  command = apply

  module {
    source = "./modules/network"
  }

  variables {
    name            = "zuz-prod"
    cidr            = "10.10.0.0/16"
    log_kms_key_arn = "arn:aws:kms:eu-west-1:333333333333:key/00000000-0000-0000-0000-000000000003"
  }

  # An apply against the mocks, so the flow-log group's ARN is known (a plan leaves it unknown).
  override_resource {
    target = aws_cloudwatch_log_group.flow
    values = { arn = "arn:aws:logs:eu-west-1:333333333333:log-group:/zuz/zuz-prod/vpc-flow-logs" }
  }

  override_resource {
    target = aws_iam_role.flow
    values = { arn = "arn:aws:iam::333333333333:role/zuz-prod-vpc-flow-logs" }
  }

  assert {
    condition     = length(output.iam_role_grants) == 1
    error_message = "the flow-log role's one grant is listed"
  }
}

run "boundary_allows_every_runtime_role_grant" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document
    probes = merge(
      var.ecs_execution_managed_probes,
      { for p in flatten([
        for g in concat(run.grants_of_module_ecs_service.iam_role_grants, run.grants_of_module_migrate_task.iam_role_grants, run.grants_of_module_network.iam_role_grants) : [
          for a in g.actions : [
            for r in g.resources : { key = "${g.role}/${g.sid == null ? "none" : g.sid}/${a}/${r == null ? "none" : r}", action = a, resource = r, denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
          ]
        ]
      ]) : p.key => p },
      # One module's grants again with the tag dropped: the key grants are refused (the tag fence has teeth).
      { for p in flatten([
        for g in run.grants_of_module_migrate_task.iam_role_grants : [
          for a in g.actions : [
            for r in g.resources : { key = "untagged/${g.role}/${g.sid}/${a}/${r}", action = a, resource = r, denied = startswith(a, "kms:") }
          ]
        ]
      ]) : p.key => p },
    )
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every action on every resource the runtime roles are granted is allowed by zuz-prod-boundary, and the same key grants without the tag are refused (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == length(var.ecs_execution_managed_probes) + length(distinct(flatten([for g in concat(run.grants_of_module_ecs_service.iam_role_grants, run.grants_of_module_migrate_task.iam_role_grants, run.grants_of_module_network.iam_role_grants) : [for a in g.actions : [for r in g.resources : "${g.role}/${g.sid == null ? "none" : g.sid}/${a}/${r == null ? "none" : r}"]]]))) + length(distinct(flatten([for g in run.grants_of_module_migrate_task.iam_role_grants : [for a in g.actions : [for r in g.resources : "${g.role}/${g.sid == null ? "none" : g.sid}/${a}/${r == null ? "none" : r}"]]])))
    error_message = "every grant became a probe"
  }

  # The master secret the migrate task reads is not a ZuZ name: the carve-out is what lets it through.
  assert {
    condition     = length([for g in run.grants_of_module_migrate_task.iam_role_grants : g if anytrue([for r in g.resources : strcontains(r, "secret:rds!db-")])]) == 1
    error_message = "the migrate execution role reads RDS's managed master secret (secret:rds!db-...), which the boundary's secret fence carves out"
  }
}

# Broken: the boundary without RdsSecretsReadOnly lets a bounded role change the policy of, rotate, overwrite or delete an RDS-managed secret.
# SecretWrites (T-2186) is a second line for those writes, so it is dropped too.
run "boundary_model_broken_without_the_rds_secret_read_only_deny" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in jsondecode(run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document).Statement : s if !contains(["RdsSecretsReadOnly", "SecretWrites"], s.Sid)] })
    probes      = { for k, p in var.boundary_probes : k => p if startswith(k, "rds_master_secret_") }
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["rds_master_secret_delete", "rds_master_secret_put_policy", "rds_master_secret_put_value", "rds_master_secret_rotate"])
    error_message = "exactly the four write probes on the RDS-managed secret are let through (got: ${join(", ", output.mismatches)})"
  }
}

# Broken: the boundary without the RDS master-secret carve-out refuses the migrate task's own secret read.
run "boundary_model_broken_without_the_rds_master_secret_carve_out" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in jsondecode(run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document).Statement : merge(s, s.Sid == "LegacySecrets" ? { NotResource = [for r in s.NotResource : r if !strcontains(r, "rds!db-")] } : {})] })
    probes = { for p in flatten([
      for g in run.grants_of_module_migrate_task.iam_role_grants : [
        for a in g.actions : [
          for r in g.resources : { key = "${g.role}/${g.sid == null ? "none" : g.sid}/${a}/${r == null ? "none" : r}", action = a, resource = r, denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
        ]
      ]
    ]) : p.key => p }
  }

  assert {
    condition     = length(output.mismatches) == 1 && strcontains(output.mismatches[0], "secret:rds!db-")
    error_message = "exactly the master-secret read is refused (got: ${join(", ", output.mismatches)})"
  }
}

# T-1406: every action and resource of the pipeline guard (the list zuz-prod-pipeline-guard renders), as a probe generated from that list, is
# refused by the service-role boundary. Allow * has no ceiling to refuse them, so a probe is refused by a Deny: for the statements no other Deny
# overlaps (PipelineControl, BuildProjects, ArtifactKey and the like) a dropped guard statement lets its probes through. It does NOT for the
# IAM-flavoured statements (PipelineRoles, GuardAndApproverPolicyVersions, ApproverGroupMembership): DenyIamWrites overlaps them, so dropping one
# leaves its probes refused; those are caught only by the statement-by-statement comparison above, not by this probe run. (GuardAndApproverPolicyDetach
# has an ArnEquals condition the evaluator does not model; the comparison covers it too.)
run "service_role_boundary_refuses_every_probe_the_pipeline_guard_refuses" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling = true
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.service_role_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "GuardAndApproverPolicyDetach"]
    })
    probes = { for p in flatten([
      for g in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.pipeline_guard_statements : [
        for a in flatten([g.Action]) : [
          for r in flatten([g.Resource]) : {
            key      = "${g.Sid}/${a}/${r}"
            action   = replace(a, "*", "")
            resource = replace(replace(r, "*", "x"), "?", "A")
            denied   = true
            context  = merge({ "aws:ResourceTag/Project" = ["zuz"] }, try(g.Condition["ForAnyValue:StringEquals"], {}))
          }
        ]
      ] if g.Sid != "GuardAndApproverPolicyDetach"
    ]) : p.key => p }
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "the service-role boundary refuses everything the pipeline guard refuses (let through: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count > 100
    error_message = "the pipeline guard's actions and resources became probes (got ${output.probe_count})"
  }
}

# Broken: the service-role boundary with one guard statement dropped (BuildProjects) lets exactly that statement's probes through.
run "service_role_boundary_broken_without_one_guard_statement" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling = true
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.service_role_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "GuardAndApproverPolicyDetach" && !contains(["BuildProjects"], s.sid)]
    })
    probes = { for p in flatten([
      for g in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.pipeline_guard_statements : [
        for a in flatten([g.Action]) : [
          for r in flatten([g.Resource]) : {
            key      = "${g.Sid}/${a}/${r}"
            action   = replace(a, "*", "")
            resource = replace(replace(r, "*", "x"), "?", "A")
            denied   = true
            context  = merge({ "aws:ResourceTag/Project" = ["zuz"] }, try(g.Condition["ForAnyValue:StringEquals"], {}))
          }
        ]
      ] if g.Sid != "GuardAndApproverPolicyDetach"
    ]) : p.key => p }
  }

  assert {
    condition = length(output.mismatches) > 0 && toset(output.mismatches) == toset(flatten([
      for g in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.pipeline_guard_statements : [
        for a in flatten([g.Action]) : [for r in flatten([g.Resource]) : "${g.Sid}/${a}/${r}"]
      ] if g.Sid == "BuildProjects"
    ]))
    error_message = "exactly the dropped statement's probes, all of them, are let through (got: ${join(", ", output.mismatches)})"
  }
}

# Broken: the same with a conditioned statement dropped (ArtifactKey, which carries the key-alias condition).
run "service_role_boundary_broken_without_the_artifact_key_statement" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling = true
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.service_role_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "GuardAndApproverPolicyDetach" && !contains(["ArtifactKey"], s.sid)]
    })
    probes = { for p in flatten([
      for g in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.pipeline_guard_statements : [
        for a in flatten([g.Action]) : [
          for r in flatten([g.Resource]) : {
            key      = "${g.Sid}/${a}/${r}"
            action   = replace(a, "*", "")
            resource = replace(replace(r, "*", "x"), "?", "A")
            denied   = true
            context  = merge({ "aws:ResourceTag/Project" = ["zuz"] }, try(g.Condition["ForAnyValue:StringEquals"], {}))
          }
        ]
      ] if g.Sid != "GuardAndApproverPolicyDetach"
    ]) : p.key => p }
  }

  assert {
    condition     = length(output.mismatches) == 3 && alltrue([for m in output.mismatches : startswith(m, "ArtifactKey/")])
    error_message = "exactly the three key actions are let through (got: ${join(", ", output.mismatches)})"
  }
}

# ---- the in-house events adapter (T-2186) ------------------------------------------------------------------------------------------

run "events_are_simulated_by_default" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition = var.provider_events == "sim" && alltrue([
      for m in concat(values(module.api), values(module.worker), values(module.jit)) :
      length(setintersection(keys(m.environment), ["PROVIDER_EVENTS", "EVENTS_SECRET_PREFIX", "EVENTS_SECRET_KMS_KEY_ID"])) == 0
    ])
    error_message = "sim is the default and gives no task a key"
  }

  assert {
    condition     = local.task_policy_json == one(module.ses[*].task_policy_json) && length(module.secrets.events_statements) == 0
    error_message = "with sim the task roles' policy is the send policy, or none"
  }
}

run "in_house_events_reach_the_api_and_the_worker" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    provider_events = "in-house"
  }

  override_module {
    target  = module.kms_secrets
    outputs = { key_arn = "arn:aws:kms:eu-west-1:333333333333:key/00000000-0000-0000-0000-000000000002", key_id = "00000000-0000-0000-0000-000000000002" }
  }

  assert {
    condition = alltrue([
      for m in concat(values(module.api), values(module.worker)) :
      m.environment["PROVIDER_EVENTS"] == "in-house" && m.environment["EVENTS_SECRET_PREFIX"] == "zuz/prod/webhooks" && m.environment["EVENTS_SECRET_KMS_KEY_ID"] == "arn:aws:kms:eu-west-1:333333333333:key/00000000-0000-0000-0000-000000000002" && m.environment["AWS_REGION"] == "eu-west-1"
    ])
    error_message = "every api and worker gets the adapter, its prefix, the key the grant names and the region"
  }

  # The policy both roles are given (infra-contract.test.ts holds each module to it, and jit to none).
  assert {
    condition = jsonencode(jsondecode(local.task_policy_json).Statement) == jsonencode([
      {
        Sid    = "EventsSecrets"
        Effect = "Allow"
        Action = [
          "secretsmanager:CreateSecret", "secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret",
          "secretsmanager:PutSecretValue", "secretsmanager:UpdateSecretVersionStage", "secretsmanager:DeleteSecret",
        ]
        Resource = ["arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/webhooks/*"]
      },
      {
        Sid       = "EventsSecretsKey"
        Effect    = "Allow"
        Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource  = ["arn:aws:kms:eu-west-1:333333333333:key/00000000-0000-0000-0000-000000000002"]
        Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.eu-west-1.amazonaws.com" } }
      },
    ])
    error_message = "the task policy is the six calls under the prefix and the use of the key through Secrets Manager, and nothing else"
  }

  assert {
    condition = alltrue([
      for m in values(module.jit) :
      length(setintersection(keys(m.environment), ["PROVIDER_EVENTS", "EVENTS_SECRET_PREFIX", "EVENTS_SECRET_KMS_KEY_ID"])) == 0
    ])
    error_message = "the card decision service gets no events key"
  }
}

run "in_house_events_keep_the_send_policy" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    provider_events = "in-house"
    ses_enabled     = true
    ses_region      = "eu-west-1"
  }

  override_module {
    target  = module.kms_secrets
    outputs = { key_arn = "arn:aws:kms:eu-west-1:333333333333:key/00000000-0000-0000-0000-000000000002", key_id = "00000000-0000-0000-0000-000000000002" }
  }

  assert {
    condition = jsonencode(jsondecode(local.task_policy_json).Statement) == jsonencode(concat(
      jsondecode(one(module.ses[*].task_policy_json)).Statement, module.secrets.events_statements
    ))
    error_message = "the send statements stay beside the events statements"
  }
}

# Every id a first apply does not know stays unknown here (T-1543): the policy's existence is known all the same.
run "in_house_events_plan_with_the_key_unknown" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    provider_events = "in-house"
  }
}

run "another_events_provider_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    provider_events = "svix"
  }

  expect_failures = [var.provider_events]
}

run "grants_of_module_secrets_events" {
  command = plan

  module {
    source = "./modules/secrets"
  }

  variables {
    prefix            = "zuz/prod"
    names             = []
    kms_key_arn       = "arn:aws:kms:eu-west-1:333333333333:key/00000000-0000-0000-0000-000000000002"
    events_secret_arn = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/webhooks/*"
  }
}

run "boundary_allows_every_events_grant" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document
    probes = { for p in flatten([
      for s in run.grants_of_module_secrets_events.events_statements : [
        for a in s.Action : [for r in s.Resource : { key = "${s.Sid}/${a}", action = a, resource = r, denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }]
      ]
    ]) : p.key => p }
  }

  assert {
    condition     = length(output.mismatches) == 0 && output.probe_count == 8
    error_message = "zuz-prod-boundary allows the eight events grants (wrong: ${join(", ", output.mismatches)})"
  }
}

# Broken: the boundary without SecretWrites lets a bounded role write any ZuZ secret.
run "boundary_model_broken_without_the_secret_writes_deny" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in jsondecode(run.the_boundary_is_an_allow_list_with_denies_and_fences.deploy_boundary_document).Statement : s if s.Sid != "SecretWrites"] })
    probes      = var.boundary_probes
  }

  assert {
    condition     = toset(output.mismatches) == toset([for k, p in var.boundary_probes : k if p.denied && (startswith(k, "runtime_secret_") || startswith(k, "events_"))]) && length(output.mismatches) == 12
    error_message = "exactly the twelve writes outside the events prefix are let through (got: ${join(", ", output.mismatches)})"
  }
}
