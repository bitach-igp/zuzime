# T-1312: prod's zuz-deploy holds PowerUserAccess on *, in an account that also runs legacy systems (Metabase, MariaDB, Elasticsearch,
# Lambdas, EC2, the bpay-terraform-state bucket, SES and SMS identities). envs/prod gives it an inline policy, zuz-prod-legacy-fence: a
# Deny per service on every resource that is not named as ZuZ names its own (NotResource), so no list of legacy resources lives in the
# code and a new legacy resource is fenced the day it exists. These tests check:
#   - the policy is composed from the partition, var.account_id and var.domain: no literal account id, region or legacy name in the
#     code that builds it, and the patterns follow the inputs;
#   - the fence denies the legacy probes (write, delete, policy and data-read actions alike, the names only here), leaves out what the
#     card leaves out (ses:Send*, sms-voice:SendTextMessage: T-1318's send fence judges those; the actions whose resource is `*`), and denies nothing ZuZ's own step 0
#     inventory names (the probes a ZuZ resource makes), judged by tests/fence-evaluator, a test-only model of IAM evaluation;
#   - broken versions of the fence, judged by the same evaluator against the same probes, are caught by exactly the probes named;
#   - the three inline policies on zuz-deploy stay under IAM's aggregate limit of 10,240 characters.
# The evaluator is our reading of IAM: it cannot catch a misreading the policy shares. Mock providers only: nothing reaches AWS.
# Not covered: the fence binds nothing until an operator applies envs/prod (docs/setup/prod-legacy.md has the post-apply probe).
#
# T-1313 (part 2 of 3) adds the tag and name fence for the services whose resources have generated ids: EC2 and VPC, ELB, ECS, KMS, ACM,
# CloudFront, WAF, CloudWatch, SNS and Backup, in two customer-managed policies on zuz-deploy (zuz-prod-tag-fence, zuz-prod-service-fence:
# the role's inline room is spent, so they are attached, not inline). The runs from `tag_fence_plan` on check:
#   - the two policies, their attachments to zuz-deploy, their sizes (IAM's 6,144-character managed limit, asserted), and that the three
#     inline policies of zuz-deploy are still the only inline ones;
#   - the tag rule on `local.tags` (Project = zuz), that every provider of envs/prod that creates resources carries it as a default tag,
#     and that no module sets its own provider or its own Project tag;
#   - the policy judged by the evaluator against tag_probes: untagged legacy resources cannot be changed, ZuZ's own (tagged Project = zuz,
#     named zuz-prod*) can, creates carry the tag, and the tag cannot be hijacked or removed;
#   - broken versions, each caught by the probes named.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_region" {
    defaults = { name = "eu-west-1" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_iam_group" {
    defaults = { users = [] }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::zuz-prod-logs-111111111111", id = "zuz-prod-logs-111111111111" }
  }
  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf" }
  }
}

# envs/prod declares these aliases; unmocked they would look for credentials.
mock_provider "aws" {
  alias = "dr"
}

mock_provider "aws" {
  alias = "ses"
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_region" {
    defaults = { name = "eu-west-1" }
  }
}

mock_provider "aws" {
  alias = "dns"
}

# T-1307: the roots' aws.edge provider (CloudFront, us-east-1), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "edge"
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

variables {
  # envs/prod's inputs (the evaluator runs ignore them).
  break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
  account_id                 = "111111111111"
  region                     = "eu-west-1"
  domain                     = "zuz.example"
  shared_account_id          = "222222222222"
  hosted_zone_id             = "Z0000000000000000000"
  ecr_registry               = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
  image_tag                  = "sha-abc123abc123"
  image_digests              = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
  locked_backup_vault_arn    = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
  admin_oidc_issuer          = "https://identitycenter.example/oidc"
  admin_oidc_client_id       = "zuz-admin"
  admin_oidc_jwks_url        = "https://identitycenter.example/oidc/keys"
  pager_endpoint             = "https://events.pager.example/integration/test/enqueue"

  # T-1318: the identity and number shared with legacy systems come in by ARN (never created by the root), and ZuZ's own named sets.
  shared_ses_identity_arn = "arn:aws:ses:eu-west-1:111111111111:identity/shared.example"
  ses_configuration_set   = "zuz-prod-notify"
  eum_send_resource_arns  = ["arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef", "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/zuz-prod-sms"]

  # The evaluator's probes: the resource is the one AWS evaluates (from the Service Authorization Reference; `*` for an account-level
  # call). The legacy names are here and nowhere in the code. Account 111111111111, region eu-west-1.
  probes = {
    s3_legacy_state_bucket_policy        = { action = "s3:PutBucketPolicy", resource = "arn:aws:s3:::bpay-terraform-state", denied = true }
    s3_legacy_state_bucket_delete        = { action = "s3:DeleteBucket", resource = "arn:aws:s3:::bpay-terraform-state", denied = true }
    s3_legacy_state_bucket_list          = { action = "s3:ListBucket", resource = "arn:aws:s3:::bpay-terraform-state", denied = true }
    s3_legacy_state_object_read          = { action = "s3:GetObject", resource = "arn:aws:s3:::bpay-terraform-state/envs/prod.tfstate", denied = true }
    s3_legacy_state_object_write         = { action = "s3:PutObject", resource = "arn:aws:s3:::bpay-terraform-state/envs/prod.tfstate", denied = true }
    s3_legacy_state_object_delete        = { action = "s3:DeleteObject", resource = "arn:aws:s3:::bpay-terraform-state/envs/prod.tfstate", denied = true }
    rds_legacy_mariadb_delete            = { action = "rds:DeleteDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:db:legacy-mariadb", denied = true }
    rds_legacy_mariadb_modify            = { action = "rds:ModifyDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:db:legacy-mariadb", denied = true }
    rds_legacy_mariadb_snapshot_delete   = { action = "rds:DeleteDBSnapshot", resource = "arn:aws:rds:eu-west-1:111111111111:snapshot:legacy-mariadb-final", denied = true }
    rds_legacy_mariadb_snapshot_restore  = { action = "rds:RestoreDBInstanceFromDBSnapshot", resource = "arn:aws:rds:eu-west-1:111111111111:snapshot:legacy-mariadb-final", denied = true }
    es_legacy_domain_query               = { action = "es:ESHttpGet", resource = "arn:aws:es:eu-west-1:111111111111:domain/legacy-search/_search", denied = true }
    es_legacy_domain_delete              = { action = "es:DeleteDomain", resource = "arn:aws:es:eu-west-1:111111111111:domain/legacy-search", denied = true }
    lambda_legacy_invoke                 = { action = "lambda:InvokeFunction", resource = "arn:aws:lambda:eu-west-1:111111111111:function:legacy-etl", denied = true }
    lambda_legacy_code_update            = { action = "lambda:UpdateFunctionCode", resource = "arn:aws:lambda:eu-west-1:111111111111:function:legacy-etl", denied = true }
    lambda_legacy_delete                 = { action = "lambda:DeleteFunction", resource = "arn:aws:lambda:eu-west-1:111111111111:function:legacy-etl", denied = true }
    dynamodb_legacy_read                 = { action = "dynamodb:GetItem", resource = "arn:aws:dynamodb:eu-west-1:111111111111:table/legacy-orders", denied = true }
    dynamodb_legacy_scan                 = { action = "dynamodb:Scan", resource = "arn:aws:dynamodb:eu-west-1:111111111111:table/legacy-orders", denied = true }
    dynamodb_legacy_table_delete         = { action = "dynamodb:DeleteTable", resource = "arn:aws:dynamodb:eu-west-1:111111111111:table/legacy-orders", denied = true }
    secrets_legacy_read                  = { action = "secretsmanager:GetSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    secrets_legacy_delete                = { action = "secretsmanager:DeleteSecret", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    secrets_legacy_policy                = { action = "secretsmanager:PutResourcePolicy", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    ssm_legacy_read                      = { action = "ssm:GetParameter", resource = "arn:aws:ssm:eu-west-1:111111111111:parameter/legacy/metabase/db-password", denied = true }
    ssm_legacy_write                     = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:111111111111:parameter/legacy/metabase/db-password", denied = true }
    ssm_legacy_delete                    = { action = "ssm:DeleteParameter", resource = "arn:aws:ssm:eu-west-1:111111111111:parameter/legacy/metabase/db-password", denied = true }
    logs_legacy_lambda_group_delete      = { action = "logs:DeleteLogGroup", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/lambda/legacy-etl", denied = true }
    logs_legacy_lambda_group_read        = { action = "logs:GetLogEvents", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/lambda/legacy-etl:log-stream:2026/12/01", denied = true }
    logs_legacy_rds_group_delete         = { action = "logs:DeleteLogGroup", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/rds/instance/legacy-mariadb/error", denied = true }
    logs_legacy_rds_group_retention      = { action = "logs:PutRetentionPolicy", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/rds/instance/legacy-mariadb/error", denied = true }
    logs_legacy_other_group_delete       = { action = "logs:DeleteLogGroup", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/legacy/metabase", denied = true }
    ses_legacy_identity_create           = { action = "ses:CreateEmailIdentity", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_legacy_identity_delete           = { action = "ses:DeleteEmailIdentity", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_legacy_identity_dkim             = { action = "ses:PutEmailIdentityDkimAttributes", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_legacy_identity_tag              = { action = "ses:TagResource", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_legacy_configuration_set_delete  = { action = "ses:DeleteConfigurationSet", resource = "arn:aws:ses:eu-west-1:111111111111:configuration-set/legacy-set", denied = true }
    sms_legacy_pool_delete               = { action = "sms-voice:DeletePool", resource = "arn:aws:sms-voice:eu-west-1:111111111111:pool/pool-0123456789abcdef0123456789abcdef", denied = true }
    sms_legacy_pool_update               = { action = "sms-voice:UpdatePool", resource = "arn:aws:sms-voice:eu-west-1:111111111111:pool/pool-0123456789abcdef0123456789abcdef", denied = true }
    sms_legacy_configuration_set_delete  = { action = "sms-voice:DeleteConfigurationSet", resource = "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/legacy-sms", denied = true }
    sms_legacy_configuration_set_tag     = { action = "sms-voice:TagResource", resource = "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/legacy-sms", denied = true }
    ses_send_stays_out                   = { action = "ses:SendEmail", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = false }
    sms_send_stays_out                   = { action = "sms-voice:SendTextMessage", resource = "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef", denied = false }
    s3_list_all_buckets                  = { action = "s3:ListAllMyBuckets", resource = "*", denied = false }
    s3_account_public_access_block_read  = { action = "s3:GetAccountPublicAccessBlock", resource = "*", denied = false }
    s3_account_public_access_block_write = { action = "s3:PutAccountPublicAccessBlock", resource = "*", denied = false }
    rds_describe_all                     = { action = "rds:DescribeDBInstances", resource = "*", denied = false }
    rds_describe_of_the_mariadb_instance = { action = "rds:DescribeDBInstances", resource = "arn:aws:rds:eu-west-1:111111111111:db:legacy-mariadb", denied = false }
    logs_describe_log_groups             = { action = "logs:DescribeLogGroups", resource = "*", denied = false }
    logs_put_resource_policy             = { action = "logs:PutResourcePolicy", resource = "*", denied = false }
    logs_create_log_delivery             = { action = "logs:CreateLogDelivery", resource = "*", denied = false }
    ssm_describe_parameters              = { action = "ssm:DescribeParameters", resource = "*", denied = false }
    secrets_list                         = { action = "secretsmanager:ListSecrets", resource = "*", denied = false }
    zuz_s3_logs_bucket_create            = { action = "s3:CreateBucket", resource = "arn:aws:s3:::zuz-prod-logs-111111111111", denied = false }
    zuz_s3_logs_bucket_policy            = { action = "s3:PutBucketPolicy", resource = "arn:aws:s3:::zuz-prod-logs-111111111111", denied = false }
    zuz_s3_logs_bucket_lifecycle         = { action = "s3:PutLifecycleConfiguration", resource = "arn:aws:s3:::zuz-prod-logs-111111111111", denied = false }
    zuz_s3_logs_bucket_list              = { action = "s3:ListBucket", resource = "arn:aws:s3:::zuz-prod-logs-111111111111", denied = false }
    zuz_s3_web_object_write              = { action = "s3:PutObject", resource = "arn:aws:s3:::zuz-prod-web-111111111111/index.html", denied = false }
    zuz_s3_web_object_read               = { action = "s3:GetObject", resource = "arn:aws:s3:::zuz-prod-web-111111111111/index.html", denied = false }
    zuz_rds_instance_create              = { action = "rds:CreateDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:db:zuz-prod", denied = false }
    zuz_rds_replica_modify               = { action = "rds:ModifyDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:db:zuz-prod-replica", denied = false }
    zuz_rds_final_snapshot               = { action = "rds:CreateDBSnapshot", resource = "arn:aws:rds:eu-west-1:111111111111:snapshot:zuz-prod-final", denied = false }
    zuz_rds_automated_snapshot_delete    = { action = "rds:DeleteDBSnapshot", resource = "arn:aws:rds:eu-west-1:111111111111:snapshot:rds:zuz-prod-2026-12-01-03-00", denied = false }
    zuz_rds_parameter_group_create       = { action = "rds:CreateDBParameterGroup", resource = "arn:aws:rds:eu-west-1:111111111111:pg:zuz-prod", denied = false }
    zuz_rds_subnet_group_create          = { action = "rds:CreateDBSubnetGroup", resource = "arn:aws:rds:eu-west-1:111111111111:subgrp:zuz-prod", denied = false }
    zuz_rds_default_parameter_group      = { action = "rds:CreateDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:pg:default.postgres16", denied = false }
    zuz_rds_default_option_group         = { action = "rds:CreateDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:og:default:postgres-16", denied = false }
    zuz_rds_tag                          = { action = "rds:AddTagsToResource", resource = "arn:aws:rds:eu-west-1:111111111111:db:zuz-prod", denied = false }
    zuz_secret_create                    = { action = "secretsmanager:CreateSecret", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:zuz/prod/db-app-password-AbCdEf", denied = false }
    zuz_secret_tag                       = { action = "secretsmanager:TagResource", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:zuz/prod/jwt-signing-key-AbCdEf", denied = false }
    zuz_parameter_deployed_record        = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:111111111111:parameter/zuz/prod/deployed-api", denied = false }
    zuz_parameter_deploy_in_progress     = { action = "ssm:DeleteParameter", resource = "arn:aws:ssm:eu-west-1:111111111111:parameter/zuz/prod/deploy-in-progress", denied = false }
    zuz_log_group_service                = { action = "logs:CreateLogGroup", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/zuz/zuz-prod-api-il", denied = false }
    zuz_log_group_migrate_retention      = { action = "logs:PutRetentionPolicy", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/zuz/zuz-prod-migrate", denied = false }
    zuz_log_group_flow_logs_key          = { action = "logs:AssociateKmsKey", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/zuz/zuz-prod/vpc-flow-logs", denied = false }
    zuz_log_group_vpn_tag                = { action = "logs:TagResource", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/zuz/zuz-prod/client-vpn", denied = false }
    zuz_log_group_waf                    = { action = "logs:CreateLogGroup", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:aws-waf-logs-zuz-prod", denied = false }
    zuz_ses_identity_create              = { action = "ses:CreateEmailIdentity", resource = "arn:aws:ses:eu-west-1:111111111111:identity/zuz.example", denied = false }
    zuz_ses_identity_dkim                = { action = "ses:PutEmailIdentityDkimAttributes", resource = "arn:aws:ses:eu-west-1:111111111111:identity/zuz.example", denied = false }
    zuz_ses_configuration_set_create     = { action = "ses:CreateConfigurationSet", resource = "arn:aws:ses:eu-west-1:111111111111:configuration-set/zuz-prod", denied = false }
    lambda_create_even_zuz_named         = { action = "lambda:CreateFunction", resource = "arn:aws:lambda:eu-west-1:111111111111:function:zuz-prod-hook", denied = true }
    dynamodb_create_even_zuz_named       = { action = "dynamodb:CreateTable", resource = "arn:aws:dynamodb:eu-west-1:111111111111:table/zuz-prod-lock", denied = true }
    es_create_even_zuz_named             = { action = "es:CreateDomain", resource = "arn:aws:es:eu-west-1:111111111111:domain/zuz-prod-search", denied = true }
    lambda_list_functions                = { action = "lambda:ListFunctions", resource = "*", denied = true }
    # Round 1 review: newly fenced actions (the broken-version run below removes exactly these).
    ses_legacy_set_notification_topic    = { action = "ses:SetIdentityNotificationTopic", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_legacy_verify_domain             = { action = "ses:VerifyDomainIdentity", resource = "*", denied = true }
    ses_legacy_active_rule_set           = { action = "ses:SetActiveReceiptRuleSet", resource = "*", denied = true }
    rds_legacy_apply_maintenance         = { action = "rds:ApplyPendingMaintenanceAction", resource = "arn:aws:rds:eu-west-1:111111111111:db:legacy-mariadb", denied = true }
    rds_legacy_reset_parameter_group     = { action = "rds:ResetDBParameterGroup", resource = "arn:aws:rds:eu-west-1:111111111111:pg:legacy-mariadb-params", denied = true }
    rds_legacy_iam_login                 = { action = "rds-db:connect", resource = "arn:aws:rds-db:eu-west-1:111111111111:dbuser:db-ABCDEFGHIJKLMNOPQRSTUVWXYZ/admin", denied = true }
    secrets_legacy_remove_replica_region = { action = "secretsmanager:RemoveRegionsFromReplication", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    secrets_legacy_stop_replica          = { action = "secretsmanager:StopReplicationToReplica", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    secrets_legacy_cancel_rotation       = { action = "secretsmanager:CancelRotateSecret", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    logs_legacy_account_policy           = { action = "logs:PutAccountPolicy", resource = "*", denied = true }
    logs_legacy_index_policy             = { action = "logs:PutIndexPolicy", resource = "*", denied = true }
    logs_legacy_transformer              = { action = "logs:PutTransformer", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/lambda/legacy-etl", denied = true }
    # Copy-out paths: a legacy source copied into a zuz-* target is refused on the source.
    rds_legacy_point_in_time_out = { action = "rds:RestoreDBInstanceToPointInTime", resource = "arn:aws:rds:eu-west-1:111111111111:db:legacy-mariadb", denied = true }
    rds_legacy_snapshot_copy_out = { action = "rds:CopyDBSnapshot", resource = "arn:aws:rds:eu-west-1:111111111111:snapshot:legacy-mariadb-final", denied = true }
    secrets_legacy_replicate_out = { action = "secretsmanager:ReplicateSecretToRegions", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
  }

  # T-1313: the tag and name fence's probes. `context` is what the request carries: aws:ResourceTag/Project is the tag of the resource
  # being changed (absent: untagged), aws:RequestTag/Project the tag the request sets, aws:TagKeys the keys it adds or removes. A legacy
  # resource has no tags; a ZuZ resource is tagged Project = zuz and named zuz-prod*. Legacy EC2 runs in us-east-1, ZuZ in eu-west-1.
  tag_probes = {
    ec2_legacy_instance_stop                   = { action = "ec2:StopInstances", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true }
    ec2_legacy_instance_terminate              = { action = "ec2:TerminateInstances", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true }
    ec2_legacy_instance_modify                 = { action = "ec2:ModifyInstanceAttribute", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true }
    ec2_legacy_instance_start                  = { action = "ec2:StartInstances", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true }
    ec2_legacy_instance_password               = { action = "ec2:GetPasswordData", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true }
    ec2_legacy_instance_security_groups        = { action = "ec2:ModifyInstanceAttribute", resource = "arn:aws:ec2:us-east-1:111111111111:security-group/sg-0123456789abcdef0", denied = true }
    ec2_legacy_eni_security_groups             = { action = "ec2:ModifyNetworkInterfaceAttribute", resource = "arn:aws:ec2:us-east-1:111111111111:network-interface/eni-0123456789abcdef0", denied = true }
    ec2_legacy_volume_modify                   = { action = "ec2:ModifyVolume", resource = "arn:aws:ec2:us-east-1:111111111111:volume/vol-0123456789abcdef0", denied = true }
    ec2_legacy_volume_detach                   = { action = "ec2:DetachVolume", resource = "arn:aws:ec2:us-east-1:111111111111:volume/vol-0123456789abcdef0", denied = true }
    ec2_legacy_volume_attach_to_instance       = { action = "ec2:AttachVolume", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true }
    ec2_legacy_volume_snapshot_copy_out        = { action = "ec2:CreateSnapshot", resource = "arn:aws:ec2:us-east-1:111111111111:volume/vol-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_legacy_instance_image_copy_out         = { action = "ec2:CreateImage", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_legacy_sg_delete                       = { action = "ec2:DeleteSecurityGroup", resource = "arn:aws:ec2:us-east-1:111111111111:security-group/sg-0123456789abcdef0", denied = true }
    ec2_legacy_sg_revoke                       = { action = "ec2:RevokeSecurityGroupIngress", resource = "arn:aws:ec2:us-east-1:111111111111:security-group/sg-0123456789abcdef0", denied = true }
    ec2_legacy_sg_authorize_with_zuz_tag       = { action = "ec2:AuthorizeSecurityGroupIngress", resource = "arn:aws:ec2:us-east-1:111111111111:security-group/sg-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_legacy_vpc_delete                      = { action = "ec2:DeleteVpc", resource = "arn:aws:ec2:us-east-1:111111111111:vpc/vpc-0123456789abcdef0", denied = true }
    ec2_legacy_subnet_create_in_legacy_vpc     = { action = "ec2:CreateSubnet", resource = "arn:aws:ec2:us-east-1:111111111111:vpc/vpc-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_legacy_sg_create_in_legacy_vpc         = { action = "ec2:CreateSecurityGroup", resource = "arn:aws:ec2:us-east-1:111111111111:vpc/vpc-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_legacy_endpoint_in_legacy_subnet       = { action = "ec2:CreateVpcEndpoint", resource = "arn:aws:ec2:us-east-1:111111111111:subnet/subnet-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_legacy_tgw_attach                      = { action = "ec2:CreateTransitGatewayVpcAttachment", resource = "arn:aws:ec2:us-east-1:111111111111:transit-gateway/tgw-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_legacy_igw_attach                      = { action = "ec2:AttachInternetGateway", resource = "arn:aws:ec2:us-east-1:111111111111:internet-gateway/igw-0123456789abcdef0", denied = true }
    ec2_legacy_eip_release                     = { action = "ec2:ReleaseAddress", resource = "arn:aws:ec2:us-east-1:111111111111:elastic-ip/eipalloc-0123456789abcdef0", denied = true }
    ec2_legacy_volume_from_legacy_snapshot     = { action = "ec2:CreateVolume", resource = "arn:aws:ec2:us-east-1::snapshot/snap-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_legacy_run_from_legacy_image           = { action = "ec2:RunInstances", resource = "arn:aws:ec2:us-east-1::image/ami-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_legacy_flow_log_on_legacy_vpc          = { action = "ec2:CreateFlowLogs", resource = "arn:aws:ec2:us-east-1:111111111111:vpc/vpc-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_hijack_tag_legacy_instance             = { action = "ec2:CreateTags", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_hijack_tag_legacy_instance_other_key   = { action = "ec2:CreateTags", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Name" = ["x"] } }
    ec2_hijack_tag_zuz_instance_remove_project = { action = "ec2:DeleteTags", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:TagKeys" = ["Project"] } }
    ec2_hijack_untag_legacy_with_project_key   = { action = "ec2:DeleteTags", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true, context = { "aws:RequestTag/Project" = ["zuz"], "aws:TagKeys" = ["Name", "Project"] } }
    ec2_untag_legacy_other_key                 = { action = "ec2:DeleteTags", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = true, context = { "aws:TagKeys" = ["Name"] } }
    ec2_create_vpc_untagged                    = { action = "ec2:CreateVpc", resource = "arn:aws:ec2:us-east-1:111111111111:vpc/vpc-new", denied = true }
    ec2_create_sg_untagged                     = { action = "ec2:CreateSecurityGroup", resource = "arn:aws:ec2:us-east-1:111111111111:security-group/sg-new", denied = true }
    ec2_create_subnet_tagged_other_value       = { action = "ec2:CreateSubnet", resource = "arn:aws:ec2:us-east-1:111111111111:subnet/subnet-new", denied = true, context = { "aws:RequestTag/Project" = ["legacy"] } }
    kms_legacy_key_decrypt                     = { action = "kms:Decrypt", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000aa", denied = true }
    kms_legacy_key_generate_data_key           = { action = "kms:GenerateDataKey", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000aa", denied = true }
    kms_legacy_key_schedule_deletion           = { action = "kms:ScheduleKeyDeletion", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000aa", denied = true }
    kms_legacy_key_policy                      = { action = "kms:PutKeyPolicy", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000aa", denied = true }
    kms_legacy_key_grant                       = { action = "kms:CreateGrant", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000aa", denied = true }
    kms_legacy_key_disable                     = { action = "kms:DisableKey", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000aa", denied = true }
    kms_hijack_tag_legacy_key                  = { action = "kms:TagResource", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000aa", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    kms_untag_zuz_key_project                  = { action = "kms:UntagResource", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000aa", denied = true, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:TagKeys" = ["Project"] } }
    kms_create_key_untagged                    = { action = "kms:CreateKey", resource = "*", denied = true }
    acm_legacy_cert_delete                     = { action = "acm:DeleteCertificate", resource = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-0000000000bb", denied = true }
    acm_legacy_cert_export                     = { action = "acm:ExportCertificate", resource = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-0000000000bb", denied = true }
    acm_hijack_tag_legacy_cert                 = { action = "acm:AddTagsToCertificate", resource = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-0000000000bb", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    acm_request_untagged                       = { action = "acm:RequestCertificate", resource = "*", denied = true }
    cloudfront_legacy_distribution_update      = { action = "cloudfront:UpdateDistribution", resource = "arn:aws:cloudfront::111111111111:distribution/E1LEGACY00000", denied = true }
    cloudfront_legacy_distribution_delete      = { action = "cloudfront:DeleteDistribution", resource = "arn:aws:cloudfront::111111111111:distribution/E1LEGACY00000", denied = true }
    cloudfront_legacy_distribution_invalidate  = { action = "cloudfront:CreateInvalidation", resource = "arn:aws:cloudfront::111111111111:distribution/E1LEGACY00000", denied = true }
    cloudfront_hijack_tag_legacy_distribution  = { action = "cloudfront:TagResource", resource = "arn:aws:cloudfront::111111111111:distribution/E1LEGACY00000", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    backup_legacy_plan_delete                  = { action = "backup:DeleteBackupPlan", resource = "arn:aws:backup:eu-west-1:111111111111:backup-plan:legacy-plan-id", denied = true }
    backup_legacy_recovery_point_delete        = { action = "backup:DeleteRecoveryPoint", resource = "arn:aws:backup:eu-west-1:111111111111:recovery-point:legacy-rp-id", denied = true }
    backup_legacy_vault_delete                 = { action = "backup:DeleteBackupVault", resource = "arn:aws:backup:eu-west-1:111111111111:backup-vault:legacy-vault", denied = true }
    backup_legacy_vault_policy                 = { action = "backup:PutBackupVaultAccessPolicy", resource = "arn:aws:backup:eu-west-1:111111111111:backup-vault:legacy-vault", denied = true }
    backup_create_vault_untagged               = { action = "backup:CreateBackupVault", resource = "*", denied = true }
    elb_legacy_lb_delete                       = { action = "elasticloadbalancing:DeleteLoadBalancer", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/legacy-lb/0123456789abcdef", denied = true }
    elb_legacy_lb_modify                       = { action = "elasticloadbalancing:ModifyLoadBalancerAttributes", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/legacy-lb/0123456789abcdef", denied = true }
    elb_legacy_lb_security_groups              = { action = "elasticloadbalancing:SetSecurityGroups", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/legacy-lb/0123456789abcdef", denied = true }
    elb_legacy_lb_add_listener                 = { action = "elasticloadbalancing:CreateListener", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/legacy-lb/0123456789abcdef", denied = true }
    elb_legacy_tg_delete                       = { action = "elasticloadbalancing:DeleteTargetGroup", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:targetgroup/legacy-tg/0123456789abcdef", denied = true }
    elb_legacy_tg_register                     = { action = "elasticloadbalancing:RegisterTargets", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:targetgroup/legacy-tg/0123456789abcdef", denied = true }
    elb_legacy_listener_modify                 = { action = "elasticloadbalancing:ModifyListener", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:listener/app/legacy-lb/0123456789abcdef/0123456789abcdef", denied = true }
    elb_legacy_rule_modify                     = { action = "elasticloadbalancing:ModifyRule", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:listener-rule/app/legacy-lb/0123456789abcdef/0123456789abcdef/0123456789abcdef", denied = true }
    elb_legacy_classic_lb_delete               = { action = "elasticloadbalancing:DeleteLoadBalancer", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/legacy-classic", denied = true }
    elb_hijack_tag_legacy_lb                   = { action = "elasticloadbalancing:AddTags", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/legacy-lb/0123456789abcdef", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    elb_create_lb_untagged                     = { action = "elasticloadbalancing:CreateLoadBalancer", resource = "*", denied = true }
    elb_create_target_group_untagged           = { action = "elasticloadbalancing:CreateTargetGroup", resource = "*", denied = true }
    ecs_legacy_cluster_delete                  = { action = "ecs:DeleteCluster", resource = "arn:aws:ecs:eu-west-1:111111111111:cluster/legacy-cluster", denied = true }
    ecs_legacy_cluster_update                  = { action = "ecs:UpdateCluster", resource = "arn:aws:ecs:eu-west-1:111111111111:cluster/legacy-cluster", denied = true }
    ecs_legacy_service_update                  = { action = "ecs:UpdateService", resource = "arn:aws:ecs:eu-west-1:111111111111:service/legacy-cluster/legacy-svc", denied = true }
    ecs_legacy_service_delete                  = { action = "ecs:DeleteService", resource = "arn:aws:ecs:eu-west-1:111111111111:service/legacy-cluster/legacy-svc", denied = true }
    ecs_legacy_task_run                        = { action = "ecs:RunTask", resource = "arn:aws:ecs:eu-west-1:111111111111:task-definition/legacy-job:3", denied = true }
    ecs_legacy_task_exec                       = { action = "ecs:ExecuteCommand", resource = "arn:aws:ecs:eu-west-1:111111111111:task/legacy-cluster/0123456789abcdef", denied = true }
    ecs_legacy_task_stop                       = { action = "ecs:StopTask", resource = "arn:aws:ecs:eu-west-1:111111111111:task/legacy-cluster/0123456789abcdef", denied = true }
    ecs_legacy_tag                             = { action = "ecs:TagResource", resource = "arn:aws:ecs:eu-west-1:111111111111:service/legacy-cluster/legacy-svc", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ecs_create_cluster_untagged                = { action = "ecs:CreateCluster", resource = "*", denied = true }
    ecs_create_service_untagged                = { action = "ecs:CreateService", resource = "*", denied = true }
    waf_legacy_web_acl_update                  = { action = "wafv2:UpdateWebACL", resource = "arn:aws:wafv2:eu-west-1:111111111111:regional/webacl/legacy-acl/0123456789abcdef", denied = true }
    waf_legacy_web_acl_delete                  = { action = "wafv2:DeleteWebACL", resource = "arn:aws:wafv2:eu-west-1:111111111111:regional/webacl/legacy-acl/0123456789abcdef", denied = true }
    waf_legacy_web_acl_logging                 = { action = "wafv2:PutLoggingConfiguration", resource = "arn:aws:wafv2:eu-west-1:111111111111:regional/webacl/legacy-acl/0123456789abcdef", denied = true }
    waf_legacy_ip_set_update                   = { action = "wafv2:UpdateIPSet", resource = "arn:aws:wafv2:eu-west-1:111111111111:regional/ipset/legacy-ips/0123456789abcdef", denied = true }
    waf_legacy_associate_to_legacy_lb          = { action = "wafv2:AssociateWebACL", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/legacy-lb/0123456789abcdef", denied = true }
    waf_legacy_global_web_acl_update           = { action = "wafv2:UpdateWebACL", resource = "arn:aws:wafv2:us-east-1:111111111111:global/webacl/legacy-edge/0123456789abcdef", denied = true }
    waf_create_web_acl_untagged                = { action = "wafv2:CreateWebACL", resource = "*", denied = true }
    sns_legacy_topic_delete                    = { action = "sns:DeleteTopic", resource = "arn:aws:sns:eu-west-1:111111111111:legacy-alerts", denied = true }
    sns_legacy_topic_publish                   = { action = "sns:Publish", resource = "arn:aws:sns:eu-west-1:111111111111:legacy-alerts", denied = true }
    sns_legacy_topic_policy                    = { action = "sns:SetTopicAttributes", resource = "arn:aws:sns:eu-west-1:111111111111:legacy-alerts", denied = true }
    sns_legacy_topic_subscribe                 = { action = "sns:Subscribe", resource = "arn:aws:sns:eu-west-1:111111111111:legacy-alerts", denied = true }
    sns_create_topic_untagged                  = { action = "sns:CreateTopic", resource = "*", denied = true }
    cloudwatch_legacy_alarm_delete             = { action = "cloudwatch:DeleteAlarms", resource = "arn:aws:cloudwatch:eu-west-1:111111111111:alarm:legacy-cpu", denied = true }
    cloudwatch_legacy_alarm_put                = { action = "cloudwatch:PutMetricAlarm", resource = "arn:aws:cloudwatch:eu-west-1:111111111111:alarm:legacy-cpu", denied = true }
    cloudwatch_legacy_alarm_disable_actions    = { action = "cloudwatch:DisableAlarmActions", resource = "arn:aws:cloudwatch:eu-west-1:111111111111:alarm:legacy-cpu", denied = true }
    cloudwatch_legacy_dashboard_delete         = { action = "cloudwatch:DeleteDashboards", resource = "arn:aws:cloudwatch::111111111111:dashboard/legacy-ops", denied = true }
    cloudwatch_legacy_dashboard_put            = { action = "cloudwatch:PutDashboard", resource = "arn:aws:cloudwatch::111111111111:dashboard/legacy-ops", denied = true }
    iam_tag_fence_new_version                  = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::111111111111:policy/zuz-prod-tag-fence", denied = true }
    iam_tag_fence_default_version              = { action = "iam:SetDefaultPolicyVersion", resource = "arn:aws:iam::111111111111:policy/zuz-prod-tag-fence", denied = true }
    iam_tag_fence_delete_version               = { action = "iam:DeletePolicyVersion", resource = "arn:aws:iam::111111111111:policy/zuz-prod-tag-fence", denied = true }
    iam_tag_fence_delete                       = { action = "iam:DeletePolicy", resource = "arn:aws:iam::111111111111:policy/zuz-prod-tag-fence", denied = true }
    iam_service_fence_new_version              = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::111111111111:policy/zuz-prod-service-fence", denied = true }
    iam_service_fence_default_version          = { action = "iam:SetDefaultPolicyVersion", resource = "arn:aws:iam::111111111111:policy/zuz-prod-service-fence", denied = true }
    iam_service_fence_delete_version           = { action = "iam:DeletePolicyVersion", resource = "arn:aws:iam::111111111111:policy/zuz-prod-service-fence", denied = true }
    iam_service_fence_delete                   = { action = "iam:DeletePolicy", resource = "arn:aws:iam::111111111111:policy/zuz-prod-service-fence", denied = true }
    zuz_ec2_vpc_create                         = { action = "ec2:CreateVpc", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-new", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_subnet_create_new                  = { action = "ec2:CreateSubnet", resource = "arn:aws:ec2:eu-west-1:111111111111:subnet/subnet-new", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_subnet_create_in_zuz_vpc           = { action = "ec2:CreateSubnet", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_sg_create_new                      = { action = "ec2:CreateSecurityGroup", resource = "arn:aws:ec2:eu-west-1:111111111111:security-group/sg-new", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_sg_create_in_zuz_vpc               = { action = "ec2:CreateSecurityGroup", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_sg_rule_authorize_sg               = { action = "ec2:AuthorizeSecurityGroupIngress", resource = "arn:aws:ec2:eu-west-1:111111111111:security-group/sg-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_sg_rule_authorize_rule             = { action = "ec2:AuthorizeSecurityGroupEgress", resource = "arn:aws:ec2:eu-west-1:111111111111:security-group-rule/sgr-new", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_default_sg_revoke                  = { action = "ec2:RevokeSecurityGroupIngress", resource = "arn:aws:ec2:eu-west-1:111111111111:security-group/sg-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_ec2_route_create                       = { action = "ec2:CreateRoute", resource = "arn:aws:ec2:eu-west-1:111111111111:route-table/rtb-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_ec2_route_table_associate              = { action = "ec2:AssociateRouteTable", resource = "arn:aws:ec2:eu-west-1:111111111111:subnet/subnet-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_ec2_route_table_create_in_zuz_vpc      = { action = "ec2:CreateRouteTable", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_igw_attach                         = { action = "ec2:AttachInternetGateway", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_ec2_nat_create_new                     = { action = "ec2:CreateNatGateway", resource = "arn:aws:ec2:eu-west-1:111111111111:natgateway/nat-new", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_nat_create_subnet                  = { action = "ec2:CreateNatGateway", resource = "arn:aws:ec2:eu-west-1:111111111111:subnet/subnet-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_nat_create_eip                     = { action = "ec2:CreateNatGateway", resource = "arn:aws:ec2:eu-west-1:111111111111:elastic-ip/eipalloc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_eip_allocate                       = { action = "ec2:AllocateAddress", resource = "arn:aws:ec2:eu-west-1:111111111111:elastic-ip/eipalloc-new", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_eip_release                        = { action = "ec2:ReleaseAddress", resource = "arn:aws:ec2:eu-west-1:111111111111:elastic-ip/eipalloc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_ec2_endpoint_create_new                = { action = "ec2:CreateVpcEndpoint", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc-endpoint/vpce-new", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_endpoint_create_vpc                = { action = "ec2:CreateVpcEndpoint", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_endpoint_create_subnet             = { action = "ec2:CreateVpcEndpoint", resource = "arn:aws:ec2:eu-west-1:111111111111:subnet/subnet-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_endpoint_create_sg                 = { action = "ec2:CreateVpcEndpoint", resource = "arn:aws:ec2:eu-west-1:111111111111:security-group/sg-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_endpoint_create_route_table        = { action = "ec2:CreateVpcEndpoint", resource = "arn:aws:ec2:eu-west-1:111111111111:route-table/rtb-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_flow_log_create_new                = { action = "ec2:CreateFlowLogs", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc-flow-log/fl-new", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_flow_log_create_vpc                = { action = "ec2:CreateFlowLogs", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_client_vpn_create                  = { action = "ec2:CreateClientVpnEndpoint", resource = "arn:aws:ec2:eu-west-1:111111111111:client-vpn-endpoint/cvpn-endpoint-new", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_client_vpn_associate               = { action = "ec2:AssociateClientVpnTargetNetwork", resource = "arn:aws:ec2:eu-west-1:111111111111:subnet/subnet-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_ec2_vpc_modify                         = { action = "ec2:ModifyVpcAttribute", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_ec2_vpc_delete                         = { action = "ec2:DeleteVpc", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_ec2_tag_own_vpc                        = { action = "ec2:CreateTags", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ec2_tag_within_create                  = { action = "ec2:CreateTags", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-new", denied = false, context = { "aws:RequestTag/Project" = ["zuz"], "ec2:CreateAction" = ["CreateVpc"] } }
    zuz_ec2_untag_other_key                    = { action = "ec2:DeleteTags", resource = "arn:aws:ec2:eu-west-1:111111111111:vpc/vpc-0a1b2c3d4e5f60718", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"], "aws:TagKeys" = ["Name"] } }
    zuz_ec2_describe_everything                = { action = "ec2:DescribeInstances", resource = "*", denied = false }
    zuz_ec2_describe_legacy_instance           = { action = "ec2:DescribeInstances", resource = "arn:aws:ec2:us-east-1:111111111111:instance/i-0123456789abcdef0", denied = false }
    zuz_kms_key_create                         = { action = "kms:CreateKey", resource = "*", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_kms_key_policy                         = { action = "kms:PutKeyPolicy", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000cc", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_kms_key_rotation                       = { action = "kms:EnableKeyRotation", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000cc", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_kms_key_decrypt                        = { action = "kms:Decrypt", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000cc", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_kms_key_grant                          = { action = "kms:CreateGrant", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000cc", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_kms_alias_create_key                   = { action = "kms:CreateAlias", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000cc", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_kms_alias_create_alias                 = { action = "kms:CreateAlias", resource = "arn:aws:kms:eu-west-1:111111111111:alias/zuz-prod-rds", denied = false }
    kms_describe_legacy_stays_open             = { action = "kms:DescribeKey", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000aa", denied = false }
    kms_list_keys_stays_open                   = { action = "kms:ListKeys", resource = "*", denied = false }
    cloudfront_tag_new_distribution            = { action = "cloudfront:TagResource", resource = "arn:aws:cloudfront::111111111111:distribution/ENEWDIST0000", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    acm_tag_new_certificate                    = { action = "acm:AddTagsToCertificate", resource = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-0000000000ee", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    acm_import_new_certificate_stays_open      = { action = "acm:ImportCertificate", resource = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-0000000000ee", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    kms_tag_new_key                            = { action = "kms:TagResource", resource = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-0000000000ff", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    ec2_delete_all_tags_zuz_instance           = { action = "ec2:DeleteTags", resource = "arn:aws:ec2:eu-west-1:111111111111:instance/i-0123456789abcdef1", denied = true, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_acm_request                            = { action = "acm:RequestCertificate", resource = "*", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_acm_delete                             = { action = "acm:DeleteCertificate", resource = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-0000000000dd", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    acm_describe_legacy_stays_open             = { action = "acm:DescribeCertificate", resource = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-0000000000bb", denied = false }
    zuz_cloudfront_update                      = { action = "cloudfront:UpdateDistribution", resource = "arn:aws:cloudfront::111111111111:distribution/E1ZUZ0000000", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_cloudfront_delete                      = { action = "cloudfront:DeleteDistribution", resource = "arn:aws:cloudfront::111111111111:distribution/E1ZUZ0000000", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_cloudfront_invalidate                  = { action = "cloudfront:CreateInvalidation", resource = "arn:aws:cloudfront::111111111111:distribution/E1ZUZ0000000", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_cloudfront_create_distribution         = { action = "cloudfront:CreateDistribution", resource = "*", denied = false }
    zuz_cloudfront_origin_access_control       = { action = "cloudfront:CreateOriginAccessControl", resource = "*", denied = false }
    zuz_cloudfront_response_headers_policy     = { action = "cloudfront:UpdateResponseHeadersPolicy", resource = "arn:aws:cloudfront::111111111111:response-headers-policy/00000000-0000-0000-0000-000000000001", denied = false }
    cloudfront_get_legacy_stays_open           = { action = "cloudfront:GetDistribution", resource = "arn:aws:cloudfront::111111111111:distribution/E1LEGACY00000", denied = false }
    backup_create_plan_untagged_new_resource   = { action = "backup:CreateBackupPlan", resource = "arn:aws:backup:eu-west-1:111111111111:backup-plan:new-plan-id", denied = true, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_backup_plan_update                     = { action = "backup:UpdateBackupPlan", resource = "arn:aws:backup:eu-west-1:111111111111:backup-plan:zuz-plan-id", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_backup_selection_create                = { action = "backup:CreateBackupSelection", resource = "arn:aws:backup:eu-west-1:111111111111:backup-plan:zuz-plan-id", denied = false, context = { "aws:ResourceTag/Project" = ["zuz"] } }
    zuz_backup_vault_create                    = { action = "backup:CreateBackupVault", resource = "arn:aws:backup:eu-west-1:111111111111:backup-vault:zuz-prod", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_backup_vault_policy                    = { action = "backup:PutBackupVaultAccessPolicy", resource = "arn:aws:backup:eu-west-1:111111111111:backup-vault:zuz-prod", denied = false }
    zuz_backup_vault_dr_notifications          = { action = "backup:PutBackupVaultNotifications", resource = "arn:aws:backup:eu-west-1:111111111111:backup-vault:zuz-prod-dr", denied = false }
    zuz_elb_lb_create                          = { action = "elasticloadbalancing:CreateLoadBalancer", resource = "*", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_elb_lb_modify                          = { action = "elasticloadbalancing:ModifyLoadBalancerAttributes", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/zuz-prod/0123456789abcdef", denied = false }
    zuz_elb_internal_lb_modify                 = { action = "elasticloadbalancing:SetSecurityGroups", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/zuz-prod-internal/0123456789abcdef", denied = false }
    zuz_elb_tg_create                          = { action = "elasticloadbalancing:CreateTargetGroup", resource = "*", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_elb_tg_modify                          = { action = "elasticloadbalancing:ModifyTargetGroupAttributes", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:targetgroup/zuz-prod-api-il/0123456789abcdef", denied = false }
    zuz_elb_listener_create                    = { action = "elasticloadbalancing:CreateListener", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/zuz-prod/0123456789abcdef", denied = false }
    zuz_elb_rule_create                        = { action = "elasticloadbalancing:CreateRule", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:listener/app/zuz-prod/0123456789abcdef/0123456789abcdef", denied = false }
    zuz_elb_rule_modify                        = { action = "elasticloadbalancing:ModifyRule", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:listener-rule/app/zuz-prod/0123456789abcdef/0123456789abcdef/0123456789abcdef", denied = false }
    zuz_elb_tag                                = { action = "elasticloadbalancing:AddTags", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/zuz-prod/0123456789abcdef", denied = false }
    elb_describe_legacy_stays_open             = { action = "elasticloadbalancing:DescribeLoadBalancers", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/legacy-lb/0123456789abcdef", denied = false }
    zuz_ecs_cluster_create                     = { action = "ecs:CreateCluster", resource = "*", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ecs_cluster_providers                  = { action = "ecs:PutClusterCapacityProviders", resource = "arn:aws:ecs:eu-west-1:111111111111:cluster/zuz-prod", denied = false }
    zuz_ecs_service_create                     = { action = "ecs:CreateService", resource = "*", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ecs_service_update                     = { action = "ecs:UpdateService", resource = "arn:aws:ecs:eu-west-1:111111111111:service/zuz-prod/zuz-prod-api-il", denied = false }
    zuz_ecs_service_delete                     = { action = "ecs:DeleteService", resource = "arn:aws:ecs:eu-west-1:111111111111:service/zuz-prod/zuz-prod-worker-il", denied = false }
    zuz_ecs_task_definition_register           = { action = "ecs:RegisterTaskDefinition", resource = "*", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_ecs_task_definition_deregister         = { action = "ecs:DeregisterTaskDefinition", resource = "*", denied = false }
    zuz_ecs_migrate_task_run                   = { action = "ecs:RunTask", resource = "arn:aws:ecs:eu-west-1:111111111111:task-definition/zuz-prod-migrate:4", denied = false }
    zuz_ecs_tag                                = { action = "ecs:TagResource", resource = "arn:aws:ecs:eu-west-1:111111111111:service/zuz-prod/zuz-prod-api-il", denied = false }
    zuz_waf_web_acl_create                     = { action = "wafv2:CreateWebACL", resource = "*", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_waf_web_acl_update                     = { action = "wafv2:UpdateWebACL", resource = "arn:aws:wafv2:eu-west-1:111111111111:regional/webacl/zuz-prod/0123456789abcdef", denied = false }
    zuz_waf_edge_web_acl_update                = { action = "wafv2:UpdateWebACL", resource = "arn:aws:wafv2:us-east-1:111111111111:global/webacl/zuz-prod-web/0123456789abcdef", denied = false }
    zuz_waf_ip_set_update                      = { action = "wafv2:UpdateIPSet", resource = "arn:aws:wafv2:eu-west-1:111111111111:regional/ipset/zuz-prod-webhook-providers/0123456789abcdef", denied = false }
    zuz_waf_associate_acl                      = { action = "wafv2:AssociateWebACL", resource = "arn:aws:wafv2:eu-west-1:111111111111:regional/webacl/zuz-prod/0123456789abcdef", denied = false }
    zuz_waf_associate_lb                       = { action = "wafv2:AssociateWebACL", resource = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/zuz-prod/0123456789abcdef", denied = false }
    zuz_waf_logging                            = { action = "wafv2:PutLoggingConfiguration", resource = "arn:aws:wafv2:eu-west-1:111111111111:regional/webacl/zuz-prod/0123456789abcdef", denied = false }
    zuz_sns_topic_create                       = { action = "sns:CreateTopic", resource = "*", denied = false, context = { "aws:RequestTag/Project" = ["zuz"] } }
    zuz_sns_topic_policy                       = { action = "sns:SetTopicAttributes", resource = "arn:aws:sns:eu-west-1:111111111111:zuz-prod-pages", denied = false }
    zuz_sns_subscribe                          = { action = "sns:Subscribe", resource = "arn:aws:sns:eu-west-1:111111111111:zuz-prod-tickets", denied = false }
    zuz_sns_tag                                = { action = "sns:TagResource", resource = "arn:aws:sns:eu-west-1:111111111111:zuz-prod-pages", denied = false }
    zuz_cloudwatch_alarm_put                   = { action = "cloudwatch:PutMetricAlarm", resource = "arn:aws:cloudwatch:eu-west-1:111111111111:alarm:zuz-prod-jit-latency", denied = false }
    zuz_cloudwatch_alarm_dataset               = { action = "cloudwatch:PutMetricAlarm", resource = "arn:aws:cloudwatch:eu-west-1:111111111111:dataset/zuz-prod", denied = false }
    zuz_cloudwatch_alarm_delete                = { action = "cloudwatch:DeleteAlarms", resource = "arn:aws:cloudwatch:eu-west-1:111111111111:alarm:zuz-prod-rds-cpu", denied = false }
    zuz_cloudwatch_dashboard_put               = { action = "cloudwatch:PutDashboard", resource = "arn:aws:cloudwatch::111111111111:dashboard/zuz-prod-money-path", denied = false }
    zuz_cloudwatch_dashboard_delete            = { action = "cloudwatch:DeleteDashboards", resource = "arn:aws:cloudwatch::111111111111:dashboard/zuz-prod-infrastructure", denied = false }
    cloudwatch_describe_alarms_stays_open      = { action = "cloudwatch:DescribeAlarms", resource = "*", denied = false }
    cloudwatch_get_metric_data_stays_open      = { action = "cloudwatch:GetMetricData", resource = "*", denied = false }
    zuz_iam_read_own_fence                     = { action = "iam:GetPolicy", resource = "arn:aws:iam::111111111111:policy/zuz-prod-tag-fence", denied = false }
  }

  # T-1318: the send carve-out's probes (the third managed policy, zuz-prod-send-fence). The shared identity is shared.example and the
  # shared number phone-0123..., both named only here and in the variables above; ZuZ's own configuration sets are zuz-prod (the module's),
  # zuz-prod-notify (var.ses_configuration_set) and zuz-prod-sms (listed in eum_send_resource_arns, as the SMS call names it). A legacy
  # number has a generated id too, so the name rule cannot tell them apart: only the ARN does.
  send_probes = {
    zuz_ses_send_own_identity                         = { action = "ses:SendEmail", resource = "arn:aws:ses:eu-west-1:111111111111:identity/zuz.example", denied = false }
    zuz_ses_send_own_configuration_set                = { action = "ses:SendEmail", resource = "arn:aws:ses:eu-west-1:111111111111:configuration-set/zuz-prod", denied = false }
    zuz_ses_send_named_configuration_set              = { action = "ses:SendEmail", resource = "arn:aws:ses:eu-west-1:111111111111:configuration-set/zuz-prod-notify", denied = false }
    zuz_ses_send_shared_identity                      = { action = "ses:SendEmail", resource = "arn:aws:ses:eu-west-1:111111111111:identity/shared.example", denied = false }
    zuz_ses_sendraw_shared_identity                   = { action = "ses:SendRawEmail", resource = "arn:aws:ses:eu-west-1:111111111111:identity/shared.example", denied = false }
    zuz_sms_send_shared_number                        = { action = "sms-voice:SendTextMessage", resource = "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef", denied = false }
    zuz_sms_send_shared_configuration_set             = { action = "sms-voice:SendTextMessage", resource = "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/zuz-prod-sms", denied = false }
    ses_send_legacy_identity                          = { action = "ses:SendEmail", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_sendraw_legacy_identity                       = { action = "ses:SendRawEmail", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_send_legacy_configuration_set                 = { action = "ses:SendEmail", resource = "arn:aws:ses:eu-west-1:111111111111:configuration-set/legacy-set", denied = true }
    sms_send_legacy_number                            = { action = "sms-voice:SendTextMessage", resource = "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-fedcba9876543210fedcba9876543210", denied = true }
    sms_send_legacy_configuration_set                 = { action = "sms-voice:SendTextMessage", resource = "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/legacy-sms", denied = true }
    sms_send_legacy_pool                              = { action = "sms-voice:SendTextMessage", resource = "arn:aws:sms-voice:eu-west-1:111111111111:pool/pool-0123456789abcdef0123456789abcdef", denied = true }
    sms_send_legacy_sender_id                         = { action = "sms-voice:SendTextMessage", resource = "arn:aws:sms-voice:eu-west-1:111111111111:sender-id/LEGACY/IL", denied = true }
    ses_shared_identity_delete                        = { action = "ses:DeleteEmailIdentity", resource = "arn:aws:ses:eu-west-1:111111111111:identity/shared.example", denied = true }
    ses_shared_identity_create                        = { action = "ses:CreateEmailIdentity", resource = "arn:aws:ses:eu-west-1:111111111111:identity/shared.example", denied = true }
    ses_shared_identity_dkim                          = { action = "ses:PutEmailIdentityDkimAttributes", resource = "arn:aws:ses:eu-west-1:111111111111:identity/shared.example", denied = true }
    ses_shared_identity_mail_from                     = { action = "ses:PutEmailIdentityMailFromAttributes", resource = "arn:aws:ses:eu-west-1:111111111111:identity/shared.example", denied = true }
    ses_shared_identity_default_set                   = { action = "ses:PutEmailIdentityConfigurationSetAttributes", resource = "arn:aws:ses:eu-west-1:111111111111:identity/shared.example", denied = true }
    ses_shared_identity_tag                           = { action = "ses:TagResource", resource = "arn:aws:ses:eu-west-1:111111111111:identity/shared.example", denied = true }
    ses_shared_identity_untag                         = { action = "ses:UntagResource", resource = "arn:aws:ses:eu-west-1:111111111111:identity/shared.example", denied = true }
    ses_shared_identity_read                          = { action = "ses:GetEmailIdentity", resource = "arn:aws:ses:eu-west-1:111111111111:identity/shared.example", denied = true }
    sms_shared_number_release                         = { action = "sms-voice:ReleasePhoneNumber", resource = "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef", denied = true }
    sms_shared_number_update                          = { action = "sms-voice:UpdatePhoneNumber", resource = "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef", denied = true }
    sms_shared_number_tag                             = { action = "sms-voice:TagResource", resource = "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef", denied = true }
    sms_shared_number_untag                           = { action = "sms-voice:UntagResource", resource = "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef", denied = true }
    sms_shared_number_pool_association                = { action = "sms-voice:AssociateOriginationIdentity", resource = "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef", denied = true }
    sms_shared_number_voice_message                   = { action = "sms-voice:SendVoiceMessage", resource = "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef", denied = true }
    sms_shared_configuration_set_delete               = { action = "sms-voice:DeleteConfigurationSet", resource = "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/zuz-prod-sms", denied = true }
    sms_shared_configuration_set_default_type         = { action = "sms-voice:SetDefaultMessageType", resource = "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/zuz-prod-sms", denied = true }
    sms_shared_configuration_set_event_destination    = { action = "sms-voice:CreateEventDestination", resource = "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/zuz-prod-sms", denied = true }
    sms_shared_configuration_set_tag                  = { action = "sms-voice:TagResource", resource = "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/zuz-prod-sms", denied = true }
    s3_object_not_judged                              = { action = "s3:GetObject", resource = "arn:aws:s3:::zuz-prod-web-111111111111/index.html", denied = false }
    ses_list_identities_stays_open                    = { action = "ses:ListEmailIdentities", resource = "*", denied = false }
    zuz_ses_identity_manage_stays_open                = { action = "ses:PutEmailIdentityDkimAttributes", resource = "arn:aws:ses:eu-west-1:111111111111:identity/zuz.example", denied = false }
    zuz_ses_configuration_set_manage_stays_open       = { action = "ses:PutConfigurationSetSendingOptions", resource = "arn:aws:ses:eu-west-1:111111111111:configuration-set/zuz-prod", denied = false }
    zuz_ses_named_configuration_set_manage_stays_open = { action = "ses:PutConfigurationSetSendingOptions", resource = "arn:aws:ses:eu-west-1:111111111111:configuration-set/zuz-prod-notify", denied = false }
    iam_send_fence_new_version                        = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::111111111111:policy/zuz-prod-send-fence", denied = true }
    iam_send_fence_default_version                    = { action = "iam:SetDefaultPolicyVersion", resource = "arn:aws:iam::111111111111:policy/zuz-prod-send-fence", denied = true }
    iam_send_fence_delete_version                     = { action = "iam:DeletePolicyVersion", resource = "arn:aws:iam::111111111111:policy/zuz-prod-send-fence", denied = true }
    iam_send_fence_delete                             = { action = "iam:DeletePolicy", resource = "arn:aws:iam::111111111111:policy/zuz-prod-send-fence", denied = true }
    iam_send_fence_read                               = { action = "iam:GetPolicy", resource = "arn:aws:iam::111111111111:policy/zuz-prod-send-fence", denied = false }
  }
}

# ---- the structure ------------------------------------------------------------------------------------------------------------

run "fence_plan" {
  command = plan

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [aws_iam_role_policy.deploy_legacy_fence, aws_iam_role_policy.deploy_pipeline_guard, aws_iam_role_policy.deploy_iam]
  }

  assert {
    condition     = aws_iam_role_policy.deploy_legacy_fence.name == "zuz-prod-legacy-fence" && aws_iam_role_policy.deploy_legacy_fence.role == aws_iam_role.deploy.name && aws_iam_role.deploy.name == "zuz-deploy"
    error_message = "zuz-deploy has an inline policy zuz-prod-legacy-fence"
  }

  # One Deny per service, each on the names ZuZ gives its own (NotResource). The three statements on services ZuZ does not use (es, lambda,
  # dynamodb) are the exception: they name Resource "*" and deny every action outright (the next assert).
  assert {
    condition = toset([for s in data.aws_iam_policy_document.legacy_fence.statement : s.sid]) == toset([
      "LegacyS3", "LegacyRds", "LegacyElasticsearch", "LegacyLambda", "LegacyDynamoDb", "LegacySecrets", "LegacyParameters", "LegacyLogs",
      "LegacySesManage", "LegacySmsManage",
    ])
    error_message = "one statement per fenced service: S3, RDS, OpenSearch/Elasticsearch, Lambda, DynamoDB, Secrets Manager, SSM, CloudWatch Logs, SES, SMS"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement :
      s.effect == "Deny" && (length((s.not_resources == null ? tolist([]) : tolist(s.not_resources))) > 0) != (length((s.resources == null ? tolist([]) : tolist(s.resources))) > 0) && (length((s.resources == null ? tolist([]) : tolist(s.resources))) == 0 || jsonencode(tolist(s.resources)) == jsonencode(["*"])) && try(length(s.not_actions), 0) == 0 && length(s.actions) > 0 && try(length(s.condition), 0) == 0 && try(length(s.principals), 0) == 0
    ])
    error_message = "every statement is an unconditional Deny of actions on NotResource (the ZuZ names), nothing else"
  }

  assert {
    condition     = alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement : alltrue([for r in(s.not_resources == null ? tolist([]) : tolist(s.not_resources)) : !contains(["*", "arn:aws:*", "arn:aws:s3:::*"], r)])]) && alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement : alltrue([for a in s.actions : a != "*" && strcontains(a, ":")])])
    error_message = "no catch-all resource or action"
  }

  # The statements the data source renders are the local the output exposes (what the evaluator runs judge, and T-1314 reuses).
  assert {
    condition = jsonencode([for s in output.legacy_fence_statements : { sid = s.sid, actions = sort(s.actions), not_resources = sort(try(s.not_resources, [])), resources = sort(try(s.resources, [])) }]) == jsonencode([
      for s in data.aws_iam_policy_document.legacy_fence.statement : { sid = s.sid, actions = sort(tolist(s.actions)), not_resources = sort((s.not_resources == null ? tolist([]) : tolist(s.not_resources))), resources = sort((s.resources == null ? tolist([]) : tolist(s.resources))) }
    ])
    error_message = "the policy document is built from the local the output exposes"
  }

  # Composed from the partition, var.account_id and var.domain: every account-scoped pattern pins var.account_id (S3 has none), SES's
  # identity is var.domain, and no pattern names a region.
  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement : alltrue([
      for r in(s.not_resources == null ? tolist([]) : tolist(s.not_resources)) : startswith(r, "arn:aws:") && (startswith(r, "arn:aws:s3:::") || strcontains(r, ":*:111111111111:"))
    ])])
    error_message = "every pattern is arn:<partition>:<service>:*:<var.account_id>: (any region), or an S3 name"
  }

  assert {
    condition     = contains(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacySesManage"]), "arn:aws:ses:*:111111111111:identity/zuz.example")
    error_message = "the SES identity pattern is var.domain, exactly"
  }

  # The name rule: what a ZuZ resource must be called (docs/setup/prod-legacy.md).
  assert {
    condition = alltrue([
      toset(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacyS3"])) == toset(["arn:aws:s3:::zuz-*"]),
      toset(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacySecrets"])) == toset(["arn:aws:secretsmanager:*:111111111111:secret:zuz/*"]),
      toset(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacyParameters"])) == toset(["arn:aws:ssm:*:111111111111:parameter/zuz/*"]),
      toset(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacyLogs"])) == toset(["arn:aws:logs:*:111111111111:log-group:/zuz/*", "arn:aws:logs:*:111111111111:log-group:aws-waf-logs-zuz-*"]),
    ])
    error_message = "buckets zuz-*, secrets zuz/*, parameters /zuz/*, log groups /zuz/* and aws-waf-logs-zuz-* (never /aws/*)"
  }

  # ses:Send* and sms-voice:SendTextMessage stay out of this fence (T-1318 adds the send rule with its carve-out).
  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement : alltrue([
      for a in s.actions : !strcontains(lower(a), "send") && !startswith(lower(a), "ses:*") && !startswith(lower(a), "sms-voice:*")
    ])])
    error_message = "no send action, and no service-wide wildcard on SES or SMS (phone numbers have generated ids)"
  }

  # The name rule's patterns follow the inputs (a second account and domain).
  # The code that builds the policy holds no literal account id, region or legacy name (comments aside).
  assert {
    condition = (
      aws_iam_role_policy.deploy_legacy_fence.name != "" &&
      !can(regex("[0-9]{12}", join("\n", [for l in split("\n", regex("(?s)# ---- legacy fence \\(T-1312\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")]))) &&
      !can(regex("[a-z]{2}-[a-z]+-[0-9]", join("\n", [for l in split("\n", regex("(?s)# ---- legacy fence \\(T-1312\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")]))) &&
      !can(regex("(?i)bpay|metabase|mariadb|legacy-(search|etl|orders)|legacy[.]example|terraform-state", join("\n", [for l in split("\n", regex("(?s)# ---- legacy fence \\(T-1312\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")])))
    )
    error_message = "the fence is composed from the partition, var.account_id and var.domain: no literal account id, region or legacy name"
  }

  # The names the patterns assume are the names the modules give (the step 0 inventory; a rename must change the fence in the same card).
  assert {
    condition = aws_iam_role_policy.deploy_legacy_fence.name != "" && alltrue([
      strcontains(file("modules/ecs-service/main.tf"), "= \"/zuz/$${var.name}\""),
      strcontains(file("modules/migrate-task/main.tf"), "= \"/zuz/$${var.name}\""),
      strcontains(file("modules/network/main.tf"), "= \"/zuz/$${var.name}/vpc-flow-logs\""),
      strcontains(file("modules/network/main.tf"), "= \"/zuz/$${var.name}/client-vpn\""),
      strcontains(file("modules/alb/main.tf"), "= \"aws-waf-logs-$${var.name}\""),
      strcontains(file("modules/secrets/main.tf"), "= \"$${var.prefix}/$${each.key}\""),
      strcontains(file("envs/prod/main.tf"), "= \"zuz/$${local.env}\""),
      strcontains(file("modules/rds/main.tf"), "identifier = var.name"),
      strcontains(file("modules/rds/main.tf"), "\"$${var.name}-replica\""),
      strcontains(file("modules/rds/main.tf"), "\"$${var.name}-final\""),
      strcontains(file("modules/ses/main.tf"), "= var.domain"),
      strcontains(file("modules/ses/main.tf"), "configuration_set_name = var.name"),
      strcontains(file("envs/prod/main.tf"), "= \"zuz-$${local.env}\""),
      strcontains(file("envs/prod/main.tf"), "= \"$${local.name}-logs-$${var.account_id}\""),
      strcontains(file("envs/prod/main.tf"), "= \"$${local.name}-web-$${var.account_id}\""),
    ])
    error_message = "the modules still name their resources zuz-prod*, zuz/prod/..., /zuz/... and aws-waf-logs-zuz-prod as the fence assumes"
  }

  # The inline size limit is a role's aggregate (zuz-iam-scope + the pipeline guard + this fence); an estimate from the same statements,
  # arrays kept (the provider writes a one-element list as a string), 250 characters kept free.
  assert {
    condition = (
      length(replace(jsonencode({ Version = "2012-10-17", Statement = [for s in data.aws_iam_policy_document.legacy_fence.statement : merge({ Sid = s.sid, Effect = s.effect, Action = tolist(s.actions) }, { for k, v in { Resource = (s.resources == null ? tolist([]) : tolist(s.resources)), NotResource = (s.not_resources == null ? tolist([]) : tolist(s.not_resources)) } : k => v if length(v) > 0 })] }), "/\\s/", "")) +
      length(replace(aws_iam_role_policy.deploy_pipeline_guard.policy, "/\\s/", "")) +
      length(replace(jsonencode({ Version = "2012-10-17", Statement = [for s in data.aws_iam_policy_document.deploy_iam.statement : merge({ Sid = s.sid, Effect = s.effect, Action = tolist(s.actions), Resource = tolist(s.resources) }, length(s.condition) == 0 ? {} : { Condition = { for c in s.condition : c.test => { (c.variable) = tolist(c.values) } } })] }), "/\\s/", ""))
    ) <= 10240 - 250
    error_message = "zuz-iam-scope, zuz-prod-pipeline-guard and zuz-prod-legacy-fence together stay under IAM's 10,240-character inline limit with 250 to spare"
  }
}

run "fence_follows_the_inputs" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    account_id = "777777777777"
    domain     = "mail.example.org"
  }

  plan_options {
    target = [aws_iam_role_policy.deploy_legacy_fence]
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement : alltrue([
      for r in(s.not_resources == null ? tolist([]) : tolist(s.not_resources)) : !strcontains(r, "111111111111") && (startswith(r, "arn:aws:s3:::") || strcontains(r, ":*:777777777777:"))
    ])])
    error_message = "the account in every pattern is var.account_id"
  }

  assert {
    condition     = contains(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacySesManage"]), "arn:aws:ses:*:777777777777:identity/mail.example.org")
    error_message = "the SES identity is var.domain"
  }
}

# ---- the model: the rendering of the structure asserted above, then broken versions ---------------------------------------------

# The policy the AWS provider renders from the statements run.fence_plan exposes (Sid, Deny, Action, NotResource).
run "model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = s.actions }, { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 })]
    })
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == 96
    error_message = "the probe set is the one this file lists (96)"
  }

  # Each legacy probe is refused by the statement of its own service, and by that one alone.
  assert {
    condition = alltrue([
      for probe, by in output.refused_by : length(by) == 1 && by[0] == {
        s3  = "LegacyS3", rds = "LegacyRds", es = "LegacyElasticsearch", lambda = "LegacyLambda", dynamodb = "LegacyDynamoDb", secrets = "LegacySecrets",
        ssm = "LegacyParameters", logs = "LegacyLogs", ses = "LegacySesManage", sms = "LegacySmsManage",
      }[split("_", probe)[0]] if strcontains(probe, "_legacy_")
    ])
    error_message = "a legacy probe is refused by its own service's statement"
  }

  # The size the model measures (white space not counted, one-element lists kept as lists: the provider's rendering is a little smaller).
  assert {
    condition     = output.policy_size <= 3600
    error_message = "the fence is ${output.policy_size} characters; keep it at 3,600 or fewer (fence_plan asserts the aggregate of the role's three inline policies)"
  }
}

# A fence whose S3 statement denies every bucket (`arn:<partition>:s3:::*` as the Resource, no ZuZ carve-out) would deny ZuZ's own
# buckets: the ZuZ S3 probes catch it.
run "model_broken_s3_denies_every_bucket" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = concat(
        [for s in run.fence_plan.legacy_fence_statements : { Sid = s.sid, Effect = "Deny", Action = s.actions, Resource = ["arn:aws:s3:::*"] } if s.sid == "LegacyS3"],
        [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = s.actions }, { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 }) if s.sid != "LegacyS3"],
      )
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["zuz_s3_logs_bucket_create", "zuz_s3_logs_bucket_lifecycle", "zuz_s3_logs_bucket_list", "zuz_s3_logs_bucket_policy", "zuz_s3_web_object_read", "zuz_s3_web_object_write"])
    error_message = "exactly the ZuZ bucket probes are denied (got: ${join(", ", output.mismatches)})"
  }
}

# A fence missing its RDS statement leaves the MariaDB instance and its snapshots open.
run "model_broken_without_the_rds_statement" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = s.actions }, { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 }) if s.sid != "LegacyRds"]
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["rds_legacy_apply_maintenance", "rds_legacy_iam_login", "rds_legacy_mariadb_delete", "rds_legacy_mariadb_modify", "rds_legacy_mariadb_snapshot_delete", "rds_legacy_mariadb_snapshot_restore", "rds_legacy_point_in_time_out", "rds_legacy_reset_parameter_group", "rds_legacy_snapshot_copy_out"])
    error_message = "exactly the MariaDB probes are allowed (got: ${join(", ", output.mismatches)})"
  }
}

# A fence that denies only writes (no Get, List or Describe-class action) lets the legacy data be read.
run "model_broken_denies_only_writes" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = [for a in s.actions : a if !strcontains(a, ":Get") && !strcontains(a, ":List") && !strcontains(a, ":Filter") && !strcontains(a, ":Start") && !strcontains(a, ":Unmask") && !strcontains(a, ":Download") && !strcontains(a, ":Describe")] }, { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 })]
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["logs_legacy_lambda_group_read", "s3_legacy_state_bucket_list", "s3_legacy_state_object_read", "secrets_legacy_read", "ssm_legacy_read"])
    error_message = "exactly the legacy read probes are allowed (got: ${join(", ", output.mismatches)})"
  }
}

# A log-group carve-out of /aws/* would hand every legacy Lambda's and RDS's log group to the deploy role.
run "model_broken_log_group_pattern_of_aws" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = s.actions }, s.sid == "LegacyLogs" ? { NotResource = concat(s.not_resources, ["arn:aws:logs:*:111111111111:log-group:/aws/*"]) } : { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 })]
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["logs_legacy_lambda_group_delete", "logs_legacy_lambda_group_read", "logs_legacy_rds_group_delete", "logs_legacy_rds_group_retention", "logs_legacy_transformer"])
    error_message = "exactly the legacy /aws/lambda and /aws/rds log-group probes are allowed (got: ${join(", ", output.mismatches)})"
  }
}

# Dropping the actions added in review (SES v1 Set*/Verify*, RDS maintenance/Reset*/IAM login, secret replication and rotation
# cancel, log account/index policies and transformers) is caught by exactly the probes for them.
run "model_broken_without_the_review_actions" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = [for a in s.actions : a if !contains(["ses:Set*", "ses:Verify*", "rds:ApplyPendingMaintenanceAction", "rds:Reset*", "rds-db:connect", "secretsmanager:RemoveRegionsFromReplication", "secretsmanager:StopReplicationToReplica", "secretsmanager:CancelRotateSecret", "logs:PutT*", "logs:PutAccountPolicy", "logs:PutIndexPolicy"], a)] }, { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 })]
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["logs_legacy_account_policy", "logs_legacy_index_policy", "logs_legacy_transformer", "rds_legacy_apply_maintenance", "rds_legacy_iam_login", "rds_legacy_reset_parameter_group", "secrets_legacy_cancel_rotation", "secrets_legacy_remove_replica_region", "secrets_legacy_stop_replica", "ses_legacy_active_rule_set", "ses_legacy_set_notification_topic", "ses_legacy_verify_domain"])
    error_message = "exactly the probes of the actions added in review are allowed (got: ${join(", ", output.mismatches)})"
  }
}

# A ZuZ-name carve-out on the three services ZuZ does not use would let lambda:CreateFunction on a zuz-* name through (a bypass until
# T-1314's boundary): the zuz-named probes catch it.
run "model_broken_zuz_carve_out_on_unused_services" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : { Sid = s.sid, Effect = "Deny", Action = s.actions, NotResource = try(s.not_resources, ["arn:aws:lambda:*:111111111111:function:zuz-*", "arn:aws:dynamodb:*:111111111111:table/zuz-*", "arn:aws:es:*:111111111111:domain/zuz-*"]) }]
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["dynamodb_create_even_zuz_named", "es_create_even_zuz_named", "lambda_create_even_zuz_named"])
    error_message = "exactly the probes that a carve-out would let through are allowed (got: ${join(", ", output.mismatches)})"
  }
}

# A statement the model cannot judge (a Condition) is never read as "allowed": every probe is a mismatch.
run "model_does_not_judge_what_it_does_not_know" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [{ Sid = "Conditional", Effect = "Deny", Action = "s3:*", NotResource = "arn:aws:s3:::zuz-*", Condition = { Bool = { "aws:SecureTransport" = "false" } } }]
    })
  }

  assert {
    condition     = length(output.mismatches) == output.probe_count
    error_message = "an unmodelled statement judges no probe"
  }
}

# ---- T-1313: the tag and name fence ----------------------------------------------------------------------------------------------

run "tag_fence_plan" {
  command = plan

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [
      aws_iam_policy.deploy_tag_fence, aws_iam_policy.deploy_service_fence, aws_iam_role_policy_attachment.deploy_tag_fence,
      aws_iam_role_policy_attachment.deploy_service_fence, aws_iam_role_policy.deploy_iam, aws_iam_role_policy.deploy_pipeline_guard,
      aws_iam_role_policy.deploy_legacy_fence, aws_cloudwatch_event_rule.access_role_assumed,
    ]
  }

  # Two customer-managed policies (the role's inline room is spent: T-1312 left about 340 of 10,240), attached to zuz-deploy.
  assert {
    condition     = aws_iam_policy.deploy_tag_fence.name == "zuz-prod-tag-fence" && aws_iam_policy.deploy_service_fence.name == "zuz-prod-service-fence"
    error_message = "two managed policies, zuz-prod-tag-fence and zuz-prod-service-fence"
  }

  assert {
    condition = alltrue([
      aws_iam_role_policy_attachment.deploy_tag_fence.role == aws_iam_role.deploy.name,
      aws_iam_role_policy_attachment.deploy_service_fence.role == aws_iam_role.deploy.name,
      aws_iam_role.deploy.name == "zuz-deploy",
      strcontains(file("envs/prod/main.tf"), "policy_arn = aws_iam_policy.deploy_tag_fence.arn"),
      strcontains(file("envs/prod/main.tf"), "policy_arn = aws_iam_policy.deploy_service_fence.arn"),
    ])
    error_message = "both policies are attached to zuz-deploy by their own ARNs"
  }

  # No fourth inline policy: the three inline policies of zuz-deploy are the ones T-1312 sized (the aggregate assert above still holds).
  assert {
    condition     = aws_iam_role.deploy.name == "zuz-deploy" && toset(flatten(regexall("resource \"aws_iam_role_policy\" \"(deploy_[a-z_]+)\" \\{", file("envs/prod/main.tf")))) == toset(["deploy_iam", "deploy_legacy_fence", "deploy_pipeline_guard"])
    error_message = "zuz-deploy has exactly its three inline policies: the tag fence is managed policies, not a fourth inline one"
  }

  # The statements the data sources render are the local the output exposes (what the evaluator runs judge, and T-1314 reuses).
  assert {
    condition = alltrue([for name, doc in { "zuz-prod-tag-fence" = data.aws_iam_policy_document.tag_fence, "zuz-prod-service-fence" = data.aws_iam_policy_document.service_fence } :
      jsonencode([for s in output.tag_fence_policies[name] : { sid = s.sid, effect = s.effect, actions = sort(coalesce(try(s.actions, null), [])), not_actions = sort(coalesce(try(s.not_actions, null), [])), resources = sort(coalesce(try(s.resources, null), [])), not_resources = sort(coalesce(try(s.not_resources, null), [])), conditions = sort([for c in coalesce(try(s.conditions, null), []) : "${c.test}|${c.variable}|${join(",", sort(c.values))}"]) }]) ==
      jsonencode([for s in doc.statement : { sid = s.sid, effect = s.effect, actions = (s.actions == null ? [] : sort(tolist(s.actions))), not_actions = (s.not_actions == null ? [] : sort(tolist(s.not_actions))), resources = (s.resources == null ? [] : sort(tolist(s.resources))), not_resources = (s.not_resources == null ? [] : sort(tolist(s.not_resources))), conditions = sort([for c in s.condition : "${c.test}|${c.variable}|${join(",", sort(tolist(c.values)))}"]) }])
    ])
    error_message = "each policy document is built from the local the output exposes"
  }

  # Shape: Deny statements are the fence; the one Allow is a read of the two policies themselves; nothing has a Principal.
  assert {
    condition = alltrue([for name, st in output.tag_fence_policies : alltrue([for s in st :
      contains(["Deny", "Allow"], s.effect) && (s.effect == "Deny" || (s.sid == "ReadFencePolicies" && length(coalesce(try(s.actions, null), [])) > 0 && alltrue([for a in coalesce(try(s.actions, null), []) : startswith(a, "iam:Get") || startswith(a, "iam:List")]) && toset(coalesce(try(s.resources, null), [])) == toset(["arn:aws:iam::111111111111:policy/zuz-prod-tag-fence", "arn:aws:iam::111111111111:policy/zuz-prod-service-fence"]) && length(coalesce(try(s.conditions, null), [])) == 0))
    ])])
    error_message = "every statement is a Deny, except ReadFencePolicies: reads of the two fence policies, for Terraform's refresh"
  }

  # The fence's own protection: no new version, no default version, no delete, of either policy (zuz-deploy has no such Allow; this is
  # the explicit Deny). Attaching and detaching the policies on zuz-deploy is zuz-iam-scope's DenyGuardedRoles, asserted below.
  assert {
    condition     = toset(flatten([for s in output.tag_fence_policies["zuz-prod-tag-fence"] : s.actions if s.sid == "DenyFencePolicyChanges"])) == toset(["iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion"]) && alltrue([for s in output.tag_fence_policies["zuz-prod-tag-fence"] : toset(coalesce(try(s.resources, null), [])) == toset(["arn:aws:iam::111111111111:policy/zuz-prod-tag-fence", "arn:aws:iam::111111111111:policy/zuz-prod-service-fence"]) && s.effect == "Deny" && length(coalesce(try(s.conditions, null), [])) == 0 if s.sid == "DenyFencePolicyChanges"])
    error_message = "DenyFencePolicyChanges denies CreatePolicyVersion, DeletePolicy, DeletePolicyVersion and SetDefaultPolicyVersion on both policy ARNs, unconditionally"
  }

  assert {
    condition = alltrue([for sid in ["DenyGuardedRoles"] : (
      alltrue([for a in ["iam:AttachRolePolicy", "iam:DetachRolePolicy"] : contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : tolist(s.actions) if s.sid == sid]), a)]) &&
      toset(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == sid])) == toset(["arn:aws:iam::111111111111:role/zuz-deploy", "arn:aws:iam::111111111111:role/zuz-break-glass"]) &&
      one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.effect if s.sid == sid]) == "Deny" &&
      length(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.condition if s.sid == sid])) == 0
    )])
    error_message = "zuz-iam-scope's DenyGuardedRoles refuses zuz-deploy any attach or detach of a policy on itself, so the attachments cannot be removed from inside"
  }

  # Sizes: IAM's managed-policy limit is 6,144 characters, white space not counted; 150 are kept free in each.
  assert {
    condition = alltrue([for name, st in output.tag_fence_policies :
      length(replace(jsonencode({ Version = "2012-10-17", Statement = [for s in st : merge({ Sid = s.sid, Effect = s.effect }, { for k, v in { Action = coalesce(try(s.actions, null), []), NotAction = coalesce(try(s.not_actions, null), []), Resource = coalesce(try(s.resources, null), []), NotResource = coalesce(try(s.not_resources, null), []) } : k => v if length(v) > 0 }, length(coalesce(try(s.conditions, null), [])) == 0 ? {} : { Condition = { for t in distinct([for c in s.conditions : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } } })] }), "/\\s/", "")) <= 6144 - 150
    ])
    error_message = "each fence policy stays under IAM's 6,144-character managed-policy limit with 150 to spare (sizes: ${jsonencode({ for name, st in output.tag_fence_policies : name => length(replace(jsonencode(st), "/\\s/", "")) })} as the output writes them)"
  }

  # The tag rule: Project = zuz, taken from local.tags (the provider's default_tags), never typed again in the fence.
  assert {
    condition     = aws_cloudwatch_event_rule.access_role_assumed.tags["Project"] == "zuz"
    error_message = "local.tags carries Project = zuz"
  }

  assert {
    condition = alltrue([
      aws_iam_role.deploy.name == "zuz-deploy",
      length(regexall("provider \"aws\" \\{", file("envs/prod/main.tf"))) == 5,
      length(regexall("default_tags \\{\\s+tags = local.tags\\s+\\}", file("envs/prod/main.tf"))) == 4,
      strcontains(file("envs/prod/main.tf"), "alias               = \"dns\"\n  region              = var.region\n  allowed_account_ids = [var.shared_account_id]\n}"),
    ])
    error_message = "all four providers that create resources in the prod account (default, dr, ses, edge) set default_tags = local.tags; only the Route 53 provider in the shared account does not"
  }

  assert {
    condition = alltrue(concat(
      [for f in fileset(path.module, "modules/{network,alb,ecs-service,migrate-task,kms,cloudfront-waf,alarms,rds,secrets,log-bucket,ses}/*.tf") : !can(regex("provider \"aws\" \\{", file(f)))],
      [for f in fileset(path.module, "modules/{network,alb,ecs-service,migrate-task,kms,cloudfront-waf,alarms,rds,secrets,log-bucket,ses}/*.tf") : !can(regex("Project\\s*=|tags_all|ignore_changes\\s*=\\s*\\[[^\\]]*tags", file(f)))],
    ))
    error_message = "no module configures its own aws provider, sets its own Project tag, or ignores tag changes: every resource gets Project = zuz from default_tags"
  }

  # The names the name rule assumes are the names envs/prod and its modules give (a rename must change the fence in the same card).
  assert {
    condition = alltrue([
      aws_iam_role.deploy.name == "zuz-deploy",
      strcontains(file("envs/prod/main.tf"), "name             = \"zuz-$${local.env}\""),
      strcontains(file("envs/prod/main.tf"), "  name               = local.name\n"),
      strcontains(file("envs/prod/main.tf"), "name                = local.name\n  vpc_id"),
      strcontains(file("envs/prod/main.tf"), "\"$${local.name}-admin\""),
      strcontains(file("envs/prod/main.tf"), "\"$${local.name}-internal\""),
      strcontains(file("envs/prod/main.tf"), "\"$${local.name}-api-$${each.key}\""),
      strcontains(file("envs/prod/main.tf"), "\"$${local.name}-web\""),
      strcontains(file("envs/prod/main.tf"), "name        = local.name\n"),
      strcontains(file("envs/prod/main.tf"), "name        = \"$${local.name}-dr\""),
      strcontains(file("envs/prod/main.tf"), "\"$${local.name}-migrate\""),
      strcontains(file("modules/alb/main.tf"), "name                       = var.name"),
      strcontains(file("modules/ecs-service/main.tf"), "name                 = substr(var.name, 0, 32)"),
      strcontains(file("modules/ecs-service/main.tf"), "family                   = var.name"),
      strcontains(file("modules/migrate-task/main.tf"), "family                   = var.name"),
      strcontains(file("modules/alarms/main.tf"), "name              = \"$${var.name}-$${each.key}\""),
      strcontains(file("modules/alarms/main.tf"), "alarm_name          = \"$${var.name}-jit-latency\""),
      strcontains(file("modules/alarms/main.tf"), "dashboard_name = \"$${var.name}-money-path\""),
      strcontains(file("modules/kms/main.tf"), "name          = \"alias/$${var.name}\""),
    ])
    error_message = "the modules still name their ELB, ECS, WAF, SNS, CloudWatch, Backup and KMS-alias resources zuz-prod* as the name rule assumes"
  }

  # The code that builds the two policies holds no literal account id, region or legacy name (comments aside).
  assert {
    condition = (
      aws_iam_role.deploy.name == "zuz-deploy" &&
      !can(regex("[0-9]{12}", join("\n", [for l in split("\n", regex("(?s)# ---- tag and name fence \\(T-1313\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")]))) &&
      !can(regex("[a-z]{2}-[a-z]+-[0-9]", join("\n", [for l in split("\n", regex("(?s)# ---- tag and name fence \\(T-1313\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")]))) &&
      !can(regex("(?i)bpay|metabase|mariadb|legacy-|exchange|terraform-state", join("\n", [for l in split("\n", regex("(?s)# ---- tag and name fence \\(T-1313\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")])))
    )
    error_message = "the tag and name fence is composed from the partition, var.account_id and local.name/local.tags: no literal account id, region or legacy name"
  }
}

run "tag_fence_follows_the_inputs" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    account_id = "777777777777"
  }

  plan_options {
    target = [aws_iam_policy.deploy_tag_fence, aws_iam_policy.deploy_service_fence]
  }

  assert {
    condition = alltrue([for name, st in output.tag_fence_policies : alltrue([for s in st : alltrue([
      for r in concat(coalesce(try(s.resources, null), []), coalesce(try(s.not_resources, null), [])) : !strcontains(r, "111111111111") && (r == "*" || !startswith(r, "arn:aws:") || strcontains(r, ":777777777777:") || strcontains(r, "::snapshot/") || strcontains(r, "::image/") || strcontains(r, "arn:aws:s3:::"))
    ])])])
    error_message = "the account in every pattern is var.account_id (AMIs and snapshots have none in their ARN)"
  }
}

# ---- the model judges the policies as the provider renders them -------------------------------------------------------------------


# The two policies, rendered as the provider writes them (Sid, Effect, Action or NotAction, Resource or NotResource, Condition), against every probe.
run "tag_model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.tag_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in concat(run.tag_fence_plan.tag_fence_policies["zuz-prod-tag-fence"], run.tag_fence_plan.tag_fence_policies["zuz-prod-service-fence"]) : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources }, length(coalesce(try(s.conditions, null), [])) == 0 ? {} : { Condition = { for t in distinct([for c in s.conditions : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } } })] })
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every tag probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == 203
    error_message = "the probe set is the one this file lists (203)"
  }

  # The statement that catches each kind of probe, and only that one (the rest of a request's story is the other statements' job).
  assert {
    condition = alltrue([
      jsonencode(output.refused_by["ec2_hijack_tag_legacy_instance"]) == jsonencode(["TagEc2HijackAdd"]),
      jsonencode(output.refused_by["ec2_legacy_instance_stop"]) == jsonencode(["TagEc2Writes"]),
      jsonencode(output.refused_by["ec2_create_vpc_untagged"]) == jsonencode(["TagEc2Writes"]),
      jsonencode(output.refused_by["ec2_legacy_sg_authorize_with_zuz_tag"]) == jsonencode(["TagEc2ParentsSubnet"]),
      jsonencode(output.refused_by["ec2_hijack_tag_zuz_instance_remove_project"]) == jsonencode(["TagProjectRemove"]),
      jsonencode(output.refused_by["kms_legacy_key_decrypt"]) == jsonencode(["TagKms"]),
      jsonencode(output.refused_by["kms_create_key_untagged"]) == jsonencode(["TagRequiredOnCreate"]),
      jsonencode(output.refused_by["ecs_legacy_service_update"]) == jsonencode(["NameEcs"]),
      jsonencode(output.refused_by["iam_tag_fence_new_version"]) == jsonencode(["DenyFencePolicyChanges"]),
    ])
    error_message = "each probe is refused by the statement built for it"
  }

  # The size the model measures (white space not counted).
  assert {
    condition     = output.policy_size <= 2 * (6144 - 150)
    error_message = "the two fence policies together are ${output.policy_size} characters"
  }
}


# Without the hijack statement ec2:CreateTags may put Project = zuz on a legacy instance, which is then ZuZ's to stop or terminate. (T1's create
# exemption lets a request that carries the tag through, so the hijack statement is the only thing in the way.)
run "tag_model_broken_without_the_tag_hijack_statement" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.tag_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in concat(run.tag_fence_plan.tag_fence_policies["zuz-prod-tag-fence"], run.tag_fence_plan.tag_fence_policies["zuz-prod-service-fence"]) : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources }, length(coalesce(try(s.conditions, null), [])) == 0 ? {} : { Condition = { for t in distinct([for c in s.conditions : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } } }) if s.sid != "TagEc2HijackAdd"] })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["ec2_hijack_tag_legacy_instance"])
    error_message = "exactly the probe that tags a legacy instance as ZuZ is allowed (got: ${join(", ", output.mismatches)})"
  }
}


# StringNotEqualsIfExists: IAM treats an absent key as a match for a negated operator and for IfExists alike, so the policy still denies an
# untagged legacy resource. The card expected this version to let an untagged legacy instance through; the model follows IAM's documented
# rule, so it does not, and the real hole is the next run (denying only resources that carry some other Project value).
# The statements with no condition are left as they are.
run "tag_model_stringnotequalsifexists_is_not_a_hole" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.tag_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in concat(run.tag_fence_plan.tag_fence_policies["zuz-prod-tag-fence"], run.tag_fence_plan.tag_fence_policies["zuz-prod-service-fence"]) : length(coalesce(try(s.conditions, null), [])) == 0 ? merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources }, length(coalesce(try(s.conditions, null), [])) == 0 ? {} : { Condition = { for t in distinct([for c in s.conditions : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } } }) : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources }, { Condition = { for t in distinct([for c in s.conditions : c.test]) : (t == "StringNotEquals" ? "StringNotEqualsIfExists" : t) => { for c in s.conditions : c.variable => c.values if c.test == t } } })] })
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "the IfExists spelling gives the same verdicts as StringNotEquals (wrong: ${join(", ", output.mismatches)})"
  }
}


# The real version of that hole: a Deny that applies only when the resource carries a Project tag with another value (a Null guard on the
# tag) lets every untagged legacy resource through.
run "tag_model_broken_denies_only_resources_tagged_otherwise" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes = var.tag_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in concat(run.tag_fence_plan.tag_fence_policies["zuz-prod-tag-fence"], run.tag_fence_plan.tag_fence_policies["zuz-prod-service-fence"]) : merge(
      { Sid = s.sid, Effect = s.effect },
      try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions },
      try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources },
      { for k, v in { Condition = merge({ for t in distinct([for c in coalesce(try(s.conditions, null), []) : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } }, { Null = { "aws:ResourceTag/Project" = "false" } }) } : k => v if length([for c in coalesce(try(s.conditions, null), []) : c if c.variable == "aws:ResourceTag/Project" && c.test == "StringNotEquals"]) > 0 },
      { for k, v in { Condition = { for t in distinct([for c in coalesce(try(s.conditions, null), []) : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } } } : k => v if length(coalesce(try(s.conditions, null), [])) > 0 && length([for c in coalesce(try(s.conditions, null), []) : c if c.variable == "aws:ResourceTag/Project" && c.test == "StringNotEquals"]) == 0 },
    )] })
  }

  assert {
    condition     = length(output.mismatches) > 40 && contains(output.mismatches, "ec2_legacy_instance_stop") && contains(output.mismatches, "kms_legacy_key_decrypt") && contains(output.mismatches, "ec2_legacy_sg_delete") && !contains(output.mismatches, "ec2_hijack_untag_legacy_with_project_key")
    error_message = "every probe that relies on an absent tag gets through (got: ${join(", ", output.mismatches)})"
  }
}


# A create exemption that never looks at aws:RequestTag (the create verbs are left out of the tag statement) lets an untagged create through,
# and one tagged with another value.
run "tag_model_broken_create_exemption_ignores_the_request_tag" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.tag_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in concat(run.tag_fence_plan.tag_fence_policies["zuz-prod-tag-fence"], run.tag_fence_plan.tag_fence_policies["zuz-prod-service-fence"]) : s.sid == "TagEc2Writes" ? merge({ Sid = s.sid, Effect = s.effect, Action = [for a in s.actions : a if !contains(["ec2:Create*", "ec2:Run*", "ec2:Allocate*", "ec2:Request*"], a)], Resource = s.resources }, { Condition = { for t in distinct([for c in s.conditions : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } } }) : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources }, length(coalesce(try(s.conditions, null), [])) == 0 ? {} : { Condition = { for t in distinct([for c in s.conditions : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } } })] })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["ec2_create_sg_untagged", "ec2_create_subnet_tagged_other_value", "ec2_create_vpc_untagged", "ec2_hijack_tag_legacy_instance_other_key"])
    error_message = "exactly the untagged create probes are allowed (got: ${join(", ", output.mismatches)})"
  }
}


# Without the statements on the parents of a create, a request that carries Project = zuz can build in a legacy VPC, subnet or security
# group, attach to a legacy transit gateway, or copy a legacy volume, snapshot or image.
run "tag_model_broken_without_the_parent_statements" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.tag_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in concat(run.tag_fence_plan.tag_fence_policies["zuz-prod-tag-fence"], run.tag_fence_plan.tag_fence_policies["zuz-prod-service-fence"]) : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources }, length(coalesce(try(s.conditions, null), [])) == 0 ? {} : { Condition = { for t in distinct([for c in s.conditions : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } } }) if !startswith(s.sid, "TagEc2Parent")] })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["ec2_legacy_endpoint_in_legacy_subnet", "ec2_legacy_flow_log_on_legacy_vpc", "ec2_legacy_instance_image_copy_out", "ec2_legacy_run_from_legacy_image", "ec2_legacy_sg_authorize_with_zuz_tag", "ec2_legacy_sg_create_in_legacy_vpc", "ec2_legacy_subnet_create_in_legacy_vpc", "ec2_legacy_tgw_attach", "ec2_legacy_volume_from_legacy_snapshot", "ec2_legacy_volume_snapshot_copy_out"])
    error_message = "exactly the probes of a create in or from a legacy parent are allowed (got: ${join(", ", output.mismatches)})"
  }
}


# An ECS pattern of cluster/* (instead of cluster/zuz-prod*) would hand every legacy cluster and service to the deploy role.
run "tag_model_broken_ecs_pattern_of_any_cluster" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes = var.tag_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in concat(run.tag_fence_plan.tag_fence_policies["zuz-prod-tag-fence"], run.tag_fence_plan.tag_fence_policies["zuz-prod-service-fence"]) : merge(
      { Sid = s.sid, Effect = s.effect },
      try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions },
      try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources },
      { for k, v in { Condition = { for t in distinct([for c in coalesce(try(s.conditions, null), []) : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } } } : k => v if length(coalesce(try(s.conditions, null), [])) > 0 },
      { for k, v in { NotResource = ["arn:aws:ecs:*:111111111111:*"] } : k => v if s.sid == "NameEcs" },
    )] })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["ecs_legacy_cluster_delete", "ecs_legacy_cluster_update", "ecs_legacy_service_delete", "ecs_legacy_service_update", "ecs_legacy_tag", "ecs_legacy_task_exec", "ecs_legacy_task_run", "ecs_legacy_task_stop"])
    error_message = "exactly the legacy ECS probes are allowed (got: ${join(", ", output.mismatches)})"
  }
}


# Without the removal statement the Project tag can be deleted from a ZuZ resource (and a request can strip it together with other keys).
run "tag_model_broken_without_the_tag_removal_statement" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.tag_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in concat(run.tag_fence_plan.tag_fence_policies["zuz-prod-tag-fence"], run.tag_fence_plan.tag_fence_policies["zuz-prod-service-fence"]) : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources }, length(coalesce(try(s.conditions, null), [])) == 0 ? {} : { Condition = { for t in distinct([for c in s.conditions : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } } }) if s.sid != "TagProjectRemove"] })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["ec2_hijack_tag_zuz_instance_remove_project", "ec2_hijack_untag_legacy_with_project_key", "kms_untag_zuz_key_project"])
    error_message = "exactly the probes that remove the Project key are allowed (got: ${join(", ", output.mismatches)})"
  }
}


# An operator the model does not know (Bool) judges no probe.
run "tag_model_does_not_judge_what_it_does_not_know" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.tag_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [{ Sid = "Conditional", Effect = "Deny", Action = "ec2:*", Resource = "*", Condition = { Bool = { "aws:SecureTransport" = "false" } } }] })
  }

  assert {
    condition     = length(output.mismatches) == output.probe_count
    error_message = "an unmodelled condition judges no probe"
  }
}

# `ec2:DeleteTags` with no Tags parameter removes every user tag, and aws:TagKeys is then absent from the request: without the Null
# statement the Project key can be stripped from a ZuZ resource that way.
run "tag_model_broken_without_the_delete_all_tags_statement" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes = var.tag_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in concat(run.tag_fence_plan.tag_fence_policies["zuz-prod-tag-fence"], run.tag_fence_plan.tag_fence_policies["zuz-prod-service-fence"]) : merge(
      { Sid = s.sid, Effect = s.effect },
      try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions },
      try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources },
      { for k, v in { Condition = { for t in distinct([for c in coalesce(try(s.conditions, null), []) : c.test]) : t => { for c in s.conditions : c.variable => c.values if c.test == t } } } : k => v if length(coalesce(try(s.conditions, null), [])) > 0 },
    ) if s.sid != "TagEc2DeleteAllTags"] })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["ec2_delete_all_tags_zuz_instance"])
    error_message = "exactly the probe that strips every tag is allowed (got: ${join(", ", output.mismatches)})"
  }
}

# ---- T-1318: the send carve-out (zuz-prod-send-fence, the third managed policy) ---------------------------------------------------
# The SES identity and the SMS number that legacy systems and ZuZ share come in by ARN (shared_ses_identity_arn, eum_send_resource_arns)
# and are never created, imported or managed here. zuz-deploy may SEND through them (and through ZuZ's own identity and configuration
# sets) and nothing else: a Deny of every ses:Send* and sms-voice:Send* on any resource outside the send allow-list, and a Deny of every
# non-send action on the shared ARNs. A phone number has a generated id, so T-1312's name rule would deny ZuZ's own SendTextMessage:
# the allow-list names the number's ARN. SES authorises SendEmail on the identity (required) and the configuration set (optional), so the
# list names both; the SMS list is what SendTextMessage is authorised against (phone number, sender id, pool, configuration set, protect
# configuration, none required; the Service Authorization Reference does not list the opt-out list for it).

run "send_fence_plan" {
  command = plan

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [aws_iam_policy.deploy_send_fence, aws_iam_role_policy_attachment.deploy_send_fence, aws_iam_role_policy.deploy_iam, aws_iam_role_policy.deploy_pipeline_guard, aws_iam_role_policy.deploy_legacy_fence]
  }

  assert {
    condition = alltrue([
      aws_iam_policy.deploy_send_fence.name == "zuz-prod-send-fence",
      aws_iam_role_policy_attachment.deploy_send_fence.role == aws_iam_role.deploy.name,
      aws_iam_role.deploy.name == "zuz-deploy",
      strcontains(file("envs/prod/main.tf"), "policy_arn = aws_iam_policy.deploy_send_fence.arn"),
    ])
    error_message = "zuz-prod-send-fence is a managed policy attached to zuz-deploy by its own ARN (the inline room is spent: it cannot be a fourth inline one)"
  }

  # The inline policies are untouched: this card adds none, and the aggregate assert in fence_plan still holds (about 9,900 of 10,240).
  assert {
    condition     = aws_iam_role.deploy.name == "zuz-deploy" && toset(flatten(regexall("resource \"aws_iam_role_policy\" \"(deploy_[a-z_]+)\" \\{", file("envs/prod/main.tf")))) == toset(["deploy_iam", "deploy_legacy_fence", "deploy_pipeline_guard"])
    error_message = "zuz-deploy still has exactly its three inline policies"
  }

  # A role takes ten managed policies: PowerUserAccess, the two tag fences and this one are four.
  assert {
    condition     = aws_iam_role.deploy.name == "zuz-deploy" && length(regexall("resource \"aws_iam_role_policy_attachment\" \"deploy_[a-z_]+\" \\{[^}]*role\\s+= aws_iam_role.deploy.name", file("envs/prod/main.tf"))) <= 8
    error_message = "zuz-deploy stays well under IAM's limit of ten attached managed policies"
  }

  # Statement by statement: the send Deny, the manage Deny (the shared ARNs are named in this plan), the policy's own protection and read.
  assert {
    condition     = jsonencode([for s in output.send_fence_policy : s.sid]) == jsonencode(["SendFenceSend", "SendFenceManage", "DenyFencePolicyChanges", "ReadFencePolicy"])
    error_message = "the policy is the send Deny, the manage Deny, its own change Deny and its own read"
  }

  assert {
    condition = alltrue([
      one([for s in output.send_fence_policy : s.effect if s.sid == "SendFenceSend"]) == "Deny",
      toset(one([for s in output.send_fence_policy : s.actions if s.sid == "SendFenceSend"])) == toset(["ses:Send*", "sms-voice:Send*"]),
      !contains(keys(one([for s in output.send_fence_policy : s if s.sid == "SendFenceSend"])), "resources"),
    ])
    error_message = "SendFenceSend denies every ses:Send* and sms-voice:Send* on NotResource"
  }

  # The allow-list: ZuZ's own identity, the shared identity, ZuZ's SES configuration sets (the module's and var.ses_configuration_set), and
  # exactly eum_send_resource_arns.
  assert {
    condition = toset(one([for s in output.send_fence_policy : s.not_resources if s.sid == "SendFenceSend"])) == toset([
      "arn:aws:ses:*:111111111111:identity/zuz.example",
      "arn:aws:ses:eu-west-1:111111111111:identity/shared.example",
      "arn:aws:ses:*:111111111111:configuration-set/zuz-prod",
      "arn:aws:ses:*:111111111111:configuration-set/zuz-prod-notify",
      "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef",
      "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/zuz-prod-sms",
    ])
    error_message = "the send allow-list is exactly ZuZ's identity, the shared identity, ZuZ's SES configuration sets and the SMS ARNs"
  }

  assert {
    condition = alltrue([for r in one([for s in output.send_fence_policy : s.not_resources if s.sid == "SendFenceSend"]) :
      !strcontains(r, "phone-number/*") && !strcontains(r, "/*") && !endswith(r, ":*")
    ])
    error_message = "no wildcard in the allow-list's tail: not phone-number/*, not identity/*"
  }

  assert {
    condition = alltrue([
      one([for s in output.send_fence_policy : s.effect if s.sid == "SendFenceManage"]) == "Deny",
      toset(one([for s in output.send_fence_policy : s.not_actions if s.sid == "SendFenceManage"])) == toset(["ses:SendEmail", "ses:SendRawEmail", "ses:SendBulkEmail", "ses:SendTemplatedEmail", "ses:SendBulkTemplatedEmail", "sms-voice:SendTextMessage"]),
      toset(one([for s in output.send_fence_policy : s.resources if s.sid == "SendFenceManage"])) == toset([
        "arn:aws:ses:eu-west-1:111111111111:identity/shared.example",
        "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef",
        "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/zuz-prod-sms",
      ]),
    ])
    error_message = "SendFenceManage denies every action except the six sends on exactly the shared identity and the SMS ARNs (no ZuZ identity, no ZuZ SES configuration set)"
  }

  assert {
    condition = alltrue([
      toset(one([for s in output.send_fence_policy : s.actions if s.sid == "DenyFencePolicyChanges"])) == toset(["iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion"]),
      one([for s in output.send_fence_policy : s.resources if s.sid == "DenyFencePolicyChanges"]) == ["arn:aws:iam::111111111111:policy/zuz-prod-send-fence"],
      one([for s in output.send_fence_policy : s.effect if s.sid == "ReadFencePolicy"]) == "Allow",
      alltrue([for a in one([for s in output.send_fence_policy : s.actions if s.sid == "ReadFencePolicy"]) : startswith(a, "iam:Get") || startswith(a, "iam:List")]),
    ])
    error_message = "the policy protects itself like the two tag fences and allows reads of itself only"
  }

  assert {
    condition = jsonencode([for s in output.send_fence_policy : { sid = s.sid, effect = s.effect, actions = sort(coalesce(try(s.actions, null), [])), not_actions = sort(coalesce(try(s.not_actions, null), [])), resources = sort(coalesce(try(s.resources, null), [])), not_resources = sort(coalesce(try(s.not_resources, null), [])) }]) == jsonencode([
      for s in data.aws_iam_policy_document.send_fence.statement : { sid = s.sid, effect = s.effect, actions = (s.actions == null ? [] : sort(tolist(s.actions))), not_actions = (s.not_actions == null ? [] : sort(tolist(s.not_actions))), resources = (s.resources == null ? [] : sort(tolist(s.resources))), not_resources = (s.not_resources == null ? [] : sort(tolist(s.not_resources))) }
    ])
    error_message = "the policy document is built from the local the output exposes"
  }

  assert {
    condition     = jsonencode(output.send_fence_statements) == jsonencode([for s in output.send_fence_policy : s if s.effect == "Deny" && s.sid != "DenyFencePolicyChanges"])
    error_message = "send_fence_statements (what T-1314's boundary reuses) is the two Deny statements of the fence, without the policy's own protection"
  }

  # Size: IAM's managed-policy limit is 6,144 characters (white space not counted); 150 kept free, as for the two tag fences. Estimated
  # from the same statements as the provider renders them (the mock renders the document as an empty one).
  assert {
    condition     = length(replace(jsonencode({ Version = "2012-10-17", Statement = [for s in output.send_fence_policy : merge({ Sid = s.sid, Effect = s.effect }, { for k, v in { Action = coalesce(try(s.actions, null), []), NotAction = coalesce(try(s.not_actions, null), []), Resource = coalesce(try(s.resources, null), []), NotResource = coalesce(try(s.not_resources, null), []) } : k => v if length(v) > 0 })] }), "/\\s/", "")) <= 6144 - 150
    error_message = "zuz-prod-send-fence is ${length(replace(jsonencode(output.send_fence_policy), "/\\s/", ""))} characters as the output writes it; the limit is 6,144 with 150 to spare"
  }

  # No literal account id, region, domain, ARN or number in the code that builds the policy (comments aside).
  assert {
    condition = (
      aws_iam_role.deploy.name == "zuz-deploy" &&
      !can(regex("[0-9]{12}", join("\n", [for l in split("\n", regex("(?s)# ---- shared send fence \\(T-1318\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")]))) &&
      !can(regex("[a-z]{2}-[a-z]+-[0-9]", join("\n", [for l in split("\n", regex("(?s)# ---- shared send fence \\(T-1318\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")]))) &&
      !can(regex("(?i)bpay|phone-[0-9a-f]|@|\\.com", join("\n", [for l in split("\n", regex("(?s)# ---- shared send fence \\(T-1318\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")])))
    )
    error_message = "the send fence is composed from the partition, var.account_id, var.domain, local.name and the variables: no account id, region, number or domain literal"
  }

  # envs/prod declares no SES identity and no SMS resource of its own: the shared ones are never in its state.
  assert {
    condition     = aws_iam_role.deploy.name == "zuz-deploy" && !can(regex("resource \"aws_(sesv2_email_identity|ses_domain_identity|ses_email_identity|pinpointsmsvoicev2_[a-z_]+|sesv2_email_identity_mail_from_attributes)\"", file("envs/prod/main.tf")))
    error_message = "envs/prod plans no SES identity or SMS resource for the shared ARNs"
  }
}

# Without shared identities there is no manage statement (an empty Resource is not a statement), and the allow-list is ZuZ's own.
run "send_fence_without_shared_identities" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    shared_ses_identity_arn = null
    ses_configuration_set   = null
    eum_send_resource_arns  = []
  }

  plan_options {
    target = [aws_iam_policy.deploy_send_fence]
  }

  assert {
    condition     = jsonencode([for s in output.send_fence_policy : s.sid]) == jsonencode(["SendFenceSend", "DenyFencePolicyChanges", "ReadFencePolicy"])
    error_message = "no shared ARN: no SendFenceManage statement"
  }

  assert {
    condition     = toset(one([for s in output.send_fence_policy : s.not_resources if s.sid == "SendFenceSend"])) == toset(["arn:aws:ses:*:111111111111:identity/zuz.example", "arn:aws:ses:*:111111111111:configuration-set/zuz-prod"])
    error_message = "the allow-list is ZuZ's own identity and configuration set, so every legacy send is denied"
  }
}

run "send_fence_follows_the_inputs" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    account_id              = "777777777777"
    domain                  = "mail.example.org"
    shared_ses_identity_arn = "arn:aws:ses:eu-west-1:777777777777:identity/other.example"
    eum_send_resource_arns  = ["arn:aws:sms-voice:eu-west-1:777777777777:pool/pool-0123456789abcdef0123456789abcdef"]
    ses_configuration_set   = null
  }

  plan_options {
    target = [aws_iam_policy.deploy_send_fence]
  }

  assert {
    condition = toset(one([for s in output.send_fence_policy : s.not_resources if s.sid == "SendFenceSend"])) == toset([
      "arn:aws:ses:*:777777777777:identity/mail.example.org", "arn:aws:ses:*:777777777777:configuration-set/zuz-prod",
      "arn:aws:ses:eu-west-1:777777777777:identity/other.example", "arn:aws:sms-voice:eu-west-1:777777777777:pool/pool-0123456789abcdef0123456789abcdef",
    ])
    error_message = "the allow-list follows var.account_id, var.domain and the two variables"
  }
}

# The shared ARNs are validated where they come in: a wildcard, a type SendTextMessage is not authorised on, or a list with no
# origination identity is refused, and so is a wildcard SES identity.
run "send_fence_refuses_a_wildcard_sms_arn" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    eum_send_resource_arns = ["arn:aws:sms-voice:eu-west-1:111111111111:phone-number/*"]
  }

  plan_options {
    target = [aws_iam_policy.deploy_send_fence]
  }

  expect_failures = [var.eum_send_resource_arns]
}

run "send_fence_refuses_sms_arns_without_an_origination_identity" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    eum_send_resource_arns = ["arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/zuz-prod-sms"]
  }

  plan_options {
    target = [aws_iam_policy.deploy_send_fence]
  }

  expect_failures = [var.eum_send_resource_arns]
}

run "send_fence_refuses_an_opt_out_list_arn" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    eum_send_resource_arns = ["arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef", "arn:aws:sms-voice:eu-west-1:111111111111:opt-out-list/zuz-prod"]
  }

  plan_options {
    target = [aws_iam_policy.deploy_send_fence]
  }

  expect_failures = [var.eum_send_resource_arns]
}

run "send_fence_refuses_a_legacy_configuration_set_name" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    ses_configuration_set = "legacy-set"
  }

  plan_options {
    target = [aws_iam_policy.deploy_send_fence]
  }

  expect_failures = [var.ses_configuration_set]
}

run "send_fence_refuses_a_foreign_account_shared_identity" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    shared_ses_identity_arn = "arn:aws:ses:eu-west-1:999999999999:identity/shared.example"
  }

  plan_options {
    target = [terraform_data.shared_arns_in_this_account]
  }

  expect_failures = [terraform_data.shared_arns_in_this_account]
}

run "send_fence_refuses_a_foreign_account_sms_arn" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    eum_send_resource_arns = ["arn:aws:sms-voice:eu-west-1:999999999999:phone-number/phone-0123456789abcdef0123456789abcdef"]
  }

  plan_options {
    target = [terraform_data.shared_arns_in_this_account]
  }

  expect_failures = [terraform_data.shared_arns_in_this_account]
}

run "send_fence_refuses_a_wildcard_ses_identity" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    shared_ses_identity_arn = "arn:aws:ses:eu-west-1:111111111111:identity/*"
  }

  plan_options {
    target = [aws_iam_policy.deploy_send_fence]
  }

  expect_failures = [var.shared_ses_identity_arn]
}

# The shared identity comes into module.ses by ARN: nothing for the zone owner to publish, and the task roles send on the ARN.
run "shared_identity_goes_into_module_ses_by_arn" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    ses_enabled = true
    ses_region  = "eu-west-1"
  }

  plan_options {
    target = [module.ses]
  }

  assert {
    condition     = length(module.ses) == 1 && module.ses[0].dns == null && output.ses_identity == null
    error_message = "with shared_ses_identity_arn module.ses creates no identity and publishes nothing"
  }

  assert {
    condition     = toset(jsondecode(module.ses[0].task_policy_json).Statement[0].Resource) == toset(["arn:aws:ses:eu-west-1:111111111111:identity/shared.example", "arn:aws:ses:eu-west-1:111111111111:configuration-set/zuz-prod"]) && module.ses[0].identity_arn == "arn:aws:ses:eu-west-1:111111111111:identity/shared.example"
    error_message = "the task roles send on the shared ARN and ZuZ's configuration set, nothing else"
  }

  assert {
    condition     = toset(jsondecode(module.ses[0].task_policy_json).Statement[1].Resource) == toset(var.eum_send_resource_arns)
    error_message = "the SMS grant is exactly eum_send_resource_arns, the list the fence carves out"
  }
}

# ---- the model: the send fence against its probes, then broken versions -----------------------------------------------------------

run "send_model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.send_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in run.send_fence_plan.send_fence_policy : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources })] })
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every send probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == 42
    error_message = "the probe set is the one this file lists (42)"
  }

  # Each kind of probe is refused by the statement built for it, and only that one.
  assert {
    condition = alltrue([
      jsonencode(output.refused_by["ses_send_legacy_identity"]) == jsonencode(["SendFenceSend"]),
      jsonencode(output.refused_by["sms_send_legacy_number"]) == jsonencode(["SendFenceSend"]),
      jsonencode(output.refused_by["ses_shared_identity_delete"]) == jsonencode(["SendFenceManage"]),
      jsonencode(output.refused_by["sms_shared_number_release"]) == jsonencode(["SendFenceManage"]),
      jsonencode(output.refused_by["ses_shared_identity_read"]) == jsonencode(["SendFenceManage"]),
      jsonencode(output.refused_by["iam_send_fence_delete"]) == jsonencode(["DenyFencePolicyChanges"]),
    ])
    error_message = "each probe is refused by the statement built for it"
  }
}

# A carve-out written as phone-number/* lets a legacy number's send through.
run "send_model_broken_carve_out_of_every_phone_number" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.send_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in run.send_fence_plan.send_fence_policy : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.sid == "SendFenceSend" ? concat(s.not_resources, ["arn:aws:sms-voice:*:111111111111:phone-number/*"]) : s.not_resources })] })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["sms_send_legacy_number"])
    error_message = "exactly the legacy number's send is allowed (got: ${join(", ", output.mismatches)})"
  }
}

# A carve-out that exempts every sms-voice action on the shared number lets it be released, updated, retagged or re-associated.
run "send_model_broken_exempts_all_sms_actions_on_the_shared_number" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.send_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in run.send_fence_plan.send_fence_policy : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.sid == "SendFenceManage" ? concat(s.not_actions, ["sms-voice:*"]) : s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources })] })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["sms_shared_configuration_set_default_type", "sms_shared_configuration_set_delete", "sms_shared_configuration_set_event_destination", "sms_shared_configuration_set_tag", "sms_shared_number_pool_association", "sms_shared_number_release", "sms_shared_number_tag", "sms_shared_number_untag", "sms_shared_number_update", "sms_shared_number_voice_message"])
    error_message = "exactly the sms-voice manage probes on the shared ARNs are allowed (got: ${join(", ", output.mismatches)})"
  }
}

# A send allow-list without ZuZ's SES configuration sets denies ZuZ's own mail: SES authorises the call on the identity and the
# configuration set, so both ARNs are evaluated and the set that is not listed is refused.
run "send_model_broken_without_the_ses_configuration_sets" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.send_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in run.send_fence_plan.send_fence_policy : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.sid == "SendFenceSend" ? [for r in s.not_resources : r if !strcontains(r, ":configuration-set/zuz-prod") || strcontains(r, "-sms")] : s.not_resources })] })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["zuz_ses_send_named_configuration_set", "zuz_ses_send_own_configuration_set"])
    error_message = "exactly ZuZ's own SendEmail with its configuration set is denied (got: ${join(", ", output.mismatches)})"
  }
}

# An SMS allow-list with the number but not its configuration set denies ZuZ's own text.
run "send_model_broken_sms_list_without_the_configuration_set" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.send_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in run.send_fence_plan.send_fence_policy : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.sid == "SendFenceSend" ? [for r in s.not_resources : r if !strcontains(r, "sms-voice") || strcontains(r, "phone-number")] : s.not_resources })] })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["zuz_sms_send_shared_configuration_set"])
    error_message = "exactly ZuZ's SendTextMessage with its configuration set is denied (got: ${join(", ", output.mismatches)})"
  }
}

# The name rule alone, without the carve-out: SMS sends are allowed only on zuz-* names. A phone number has a generated id, so ZuZ's own
# SendTextMessage through the shared number is denied (the bug the reviewer found in T-1312's first reading).
run "send_model_broken_name_rule_without_the_carve_out" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes = var.send_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = concat(
      [for s in run.send_fence_plan.send_fence_policy : merge({ Sid = s.sid, Effect = s.effect }, try(s.actions, null) != null ? { Action = s.actions } : { NotAction = s.not_actions }, try(s.resources, null) != null ? { Resource = s.resources } : { NotResource = s.not_resources }) if s.sid != "SendFenceSend"],
      [
        { Sid = "NameRuleSes", Effect = "Deny", Action = ["ses:Send*"], NotResource = [for r in one([for s in run.send_fence_plan.send_fence_policy : s.not_resources if s.sid == "SendFenceSend"]) : r if startswith(r, "arn:aws:ses")] },
        { Sid = "NameRuleSms", Effect = "Deny", Action = ["sms-voice:Send*"], NotResource = ["arn:aws:sms-voice:*:111111111111:*/zuz-*"] },
      ],
    ) })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["zuz_sms_send_shared_number"])
    error_message = "ZuZ's own SendTextMessage through the shared number is denied (got: ${join(", ", output.mismatches)})"
  }
}

run "send_model_does_not_judge_what_it_does_not_know" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    probes      = var.send_probes
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [{ Sid = "Conditional", Effect = "Deny", Action = "ses:*", Resource = "*", Condition = { Bool = { "aws:SecureTransport" = "false" } } }] })
  }

  assert {
    condition     = length(output.mismatches) == output.probe_count
    error_message = "an unmodelled condition judges no probe"
  }
}

# ---- zuz-prod-boundary refuses everything these fences refuse (T-1401) ---------------------------------------------------------------
# zuz-deploy's fences cannot be copied into a boundary (6,144 characters), so a role zuz-deploy creates carries zuz-prod-boundary: an
# allow-list of the services the runtime roles use, with a compact name fence for secrets and log groups and the send fence for ses and
# sms-voice. This holds the boundary to the same probes: every legacy probe and every send probe that zuz-deploy's fences deny is denied
# by the boundary too (by its ceiling when the service is outside the allow-list, by a statement of its own when it is inside). The
# probes are the ones above, in this file's account; tests/prod-iam-boundary.tftest.hcl has the boundary's own.

run "boundary_plan" {
  command = plan

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [aws_iam_policy.deploy_boundary]
  }

  assert {
    condition     = length(replace(output.deploy_boundary_document, "/\\s/", "")) <= 4000
    error_message = "the boundary is at most 4,000 characters here too (this file's inputs: the shared identity, two SMS ARNs, an extra configuration set)"
  }
}

run "boundary_refuses_every_legacy_and_send_probe_the_fences_refuse" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = run.boundary_plan.deploy_boundary_document
    probes      = { for k, p in merge(var.probes, var.send_probes) : k => p if p.denied }
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "the boundary refuses every probe zuz-deploy's legacy and send fences refuse (let through: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count > 60
    error_message = "the denied legacy and send probes were all judged (got ${output.probe_count})"
  }
}

# Broken: the old boundary, a ceiling of every action. The services outside the allow-list (s3, rds, es, lambda, dynamodb, ssm) are let
# through; the ones inside it (secrets, logs, ses, sms-voice) are still refused by the boundary's own fences.
run "boundary_model_broken_ceiling_of_everything_lets_the_legacy_stores_through" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = jsonencode({ Version = "2012-10-17", Statement = [for s in jsondecode(run.boundary_plan.deploy_boundary_document).Statement : merge(s, s.Sid == "Ceiling" ? { Action = ["*"] } : {})] })
    probes      = { for k, p in merge(var.probes, var.send_probes) : k => p if p.denied }
  }

  assert {
    condition     = length(output.mismatches) > 20 && alltrue([for m in output.mismatches : anytrue([for svc in ["s3_", "rds_", "es_", "lambda_", "dynamodb_", "ssm_", "iam_"] : startswith(m, svc)])])
    error_message = "exactly the probes of services outside the allow-list are let through (got: ${join(", ", output.mismatches)})"
  }
}
