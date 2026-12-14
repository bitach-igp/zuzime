# T-1540: staging runs a single-AZ database (owner decision 2026-12-14: a cheaper staging; no RDS Multi-AZ standby). envs/staging
# passes var.db_multi_az (default false) to modules/rds; prod's root passes nothing and keeps the module's Multi-AZ default (rds.tftest.hcl,
# prod_root_keeps_the_multi_az_default). A test reads a root's own outputs, not a child module's, so the assertions read the root output
# rds_multi_az (= aws_db_instance.this.multi_az). module.rds is NOT overridden: it is applied alone against the mocks (a mocked plan leaves
# the instance's attributes unknown). Providers are mocked, so nothing reaches AWS.
#
# T-1546: the same whole-root harness also checks the preview db-tool task, which holds the database's master credentials: its image is
# zuz/migrate in the shared account's ECR (var.ecr_registry, by the release's migrate digest; T-1558 replaced the mirrored postgres image),
# its group reaches S3 through the gateway endpoint's prefix list for the image layers, and it has no 0.0.0.0/0 rule.

mock_provider "aws" {
  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::444444444444:policy/zuz-deploy-boundary" }
  }
  mock_resource "aws_db_instance" {
    defaults = { master_user_secret = [{ secret_arn = "arn:aws:secretsmanager:il-central-1:444444444444:secret:rds-master-AbCdEf", secret_status = "active", kms_key_id = "alias/zuz" }] }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:il-central-1:444444444444:key/00000000-0000-0000-0000-000000000001" }
  }
  # T-1546: the S3 gateway endpoint's prefix list (module.network.s3_prefix_list_id, validated pl-<hex> by modules/migrate-task).
  mock_resource "aws_vpc_endpoint" {
    defaults = { prefix_list_id = "pl-63a5400a" }
  }
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:il-central-1:444444444444:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:il-central-1:444444444444:certificate/00000000-0000-0000-0000-000000000000" }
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
  # arn: envs/shared's module.ecr (T-0086) reads the caller's issuing role through aws_iam_session_context, which validates it.
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444", arn = "arn:aws:sts::444444444444:assumed-role/admin/test" }
  }

  # envs/shared (the SCP runs at the end). ARNs are validated at plan time, so they must look real.
  mock_data "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::zuzime-tfstate" }
  }
  mock_data "aws_dynamodb_table" {
    defaults = { arn = "arn:aws:dynamodb:us-east-1:111111111111:table/zuzime-tfstate-lock" }
  }
  mock_data "aws_kms_alias" {
    defaults = { target_key_arn = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:us-east-1:111111111111:repository/zuz/api" }
  }
  mock_resource "aws_route53_zone" {
    defaults = { arn = "arn:aws:route53:::hostedzone/Z000000000000" }
  }
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/mock" }
  }
}

# envs/staging declares these aliases; unused by the asserts, but an unmocked alias would look for real credentials.
mock_provider "aws" {
  alias = "dr"
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
  }
}

mock_provider "aws" {
  alias = "ses"
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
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
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
  }
}

# The whole-root plan needs the alarms module's outputs, which a mocked plan cannot know. module.rds is NOT overridden: its multi_az is the
# subject.
override_module {
  target = module.alarms
  outputs = {
    pages_topic_arn    = "arn:aws:sns:il-central-1:444444444444:zuz-pages"
    tickets_topic_arn  = "arn:aws:sns:il-central-1:444444444444:zuz-tickets"
    kms_key_arn        = "arn:aws:kms:il-central-1:444444444444:key/00000000-0000-0000-0000-000000000000"
    dashboard_names    = ["zuz-money-path", "zuz-infrastructure"]
    alarm_descriptions = []
  }
}


variables {
  account_id              = "444444444444"
  shared_account_id       = "111111111111"
  hosted_zone_id          = "Z0000000000000000000"
  ecr_registry            = "111111111111.dkr.ecr.il-central-1.amazonaws.com"
  preview_ecr_registry    = "111111111111.dkr.ecr.us-east-1.amazonaws.com"
  image_tag               = "abc1234"
  image_digests           = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
  locked_backup_vault_arn = "arn:aws:backup:eu-central-1:111111111111:backup-vault:zuz-locked"
  pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
  region                  = "il-central-1"
}

# A mocked plan cannot know the ACM validation records, so the certificate is applied alone first (against the mocks), as the other
# whole-root runs of envs/staging do.
run "staging_certificate" {
  command = apply

  module {
    source = "./envs/staging"
  }

  plan_options {
    target = [aws_acm_certificate.this]
  }
}

run "staging_database_is_single_az_by_default" {
  command = apply

  module {
    source = "./envs/staging"
  }

  plan_options {
    target = [module.rds]
  }

  assert {
    condition     = output.rds_multi_az == false
    error_message = "staging's database must have no Multi-AZ standby by default (T-1540)"
  }
}

run "staging_database_can_be_made_multi_az_again" {
  command = apply

  module {
    source = "./envs/staging"
  }

  variables {
    db_multi_az = true
  }

  plan_options {
    target = [module.rds]
  }

  assert {
    condition     = output.rds_multi_az == true
    error_message = "var.db_multi_az = true must bring the standby back in staging (the back-out of T-1540)"
  }
}

# T-1546: public ECR has no VPC endpoint and serves layers from CloudFront, which the db-tool group cannot reach (443 only to the VPC range
# and, since T-1546, S3's prefix list). T-1558: the task runs the release's zuz/migrate image (psql is in it), by the same digest as the
# migrate task, so the image follows every release.
run "staging_db_tool_runs_the_migrate_image_by_digest" {
  command = apply

  module {
    source = "./envs/staging"
  }

  plan_options {
    target = [aws_ecs_task_definition.db_tool, aws_vpc_security_group_egress_rule.db_tool_s3, aws_iam_role_policy_attachment.db_tool_execution]
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.db_tool.container_definitions)[0].image == "111111111111.dkr.ecr.il-central-1.amazonaws.com/zuz/migrate@sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    error_message = "the db-tool image is <var.ecr_registry>/zuz/migrate@<the release's migrate digest, the file-level variables' sha256:eee...>, never a tag and never public ECR (T-1558)"
  }

  assert {
    condition     = can(regex("^[0-9]{12}\\.dkr\\.ecr\\.[a-z0-9-]+\\.amazonaws\\.com/zuz/migrate@sha256:[0-9a-f]{64}$", jsondecode(aws_ecs_task_definition.db_tool.container_definitions)[0].image))
    error_message = "the db-tool image is a private ECR reference by sha256 digest"
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.db_tool.container_definitions)[0].command == ["psql", "--version"] && jsondecode(aws_ecs_task_definition.db_tool.container_definitions)[0].readonlyRootFilesystem == true
    error_message = "the db-tool container is otherwise unchanged: psql, read-only root filesystem"
  }

  assert {
    condition     = endswith(aws_iam_role_policy_attachment.db_tool_execution.policy_arn, ":policy/service-role/AmazonECSTaskExecutionRolePolicy")
    error_message = "the db-tool execution role pulls with the managed ECS execution policy, as every other execution role does (the repository's Pull statement names zuz-staging-*-execution)"
  }
}

# T-1558: the db-tool follows the release: a new migrate digest is a new db-tool image and nothing else about the container changes.
run "staging_db_tool_follows_the_migrate_digest" {
  command = apply

  module {
    source = "./envs/staging"
  }

  variables {
    image_digests = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:1111111111111111111111111111111111111111111111111111111111111111" }
  }

  plan_options {
    target = [aws_ecs_task_definition.db_tool]
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.db_tool.container_definitions)[0].image == "111111111111.dkr.ecr.il-central-1.amazonaws.com/zuz/migrate@sha256:1111111111111111111111111111111111111111111111111111111111111111"
    error_message = "the db-tool image is the migrate digest of the release being deployed (T-1558)"
  }
}

run "staging_db_tool_group_reaches_s3_through_the_prefix_list_and_not_the_internet" {
  command = apply

  module {
    source = "./envs/staging"
  }

  plan_options {
    target = [aws_security_group.db_tool, aws_vpc_security_group_egress_rule.db_tool_s3, aws_vpc_security_group_egress_rule.db_tool_postgres, aws_vpc_security_group_egress_rule.db_tool_https]
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.db_tool_s3.security_group_id == aws_security_group.db_tool.id &&
      aws_vpc_security_group_egress_rule.db_tool_s3.from_port == 443 &&
      aws_vpc_security_group_egress_rule.db_tool_s3.to_port == 443 &&
      aws_vpc_security_group_egress_rule.db_tool_s3.ip_protocol == "tcp" &&
      aws_vpc_security_group_egress_rule.db_tool_s3.prefix_list_id == "pl-63a5400a" &&
      aws_vpc_security_group_egress_rule.db_tool_s3.cidr_ipv4 == null
    )
    error_message = "the db-tool group gets tcp 443 to the S3 gateway endpoint's prefix list (the mocked endpoint's pl-63a5400a), and no CIDR (T-1546; the same shape as modules/migrate-task's s3 rule; tools/db-tool-image.test.mjs reads that it is module.network.s3_prefix_list_id)"
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.db_tool_https.cidr_ipv4 != null &&
      aws_vpc_security_group_egress_rule.db_tool_https.prefix_list_id == null &&
      aws_vpc_security_group_egress_rule.db_tool_https.from_port == 443 &&
      aws_vpc_security_group_egress_rule.db_tool_postgres.from_port == 5432 &&
      aws_vpc_security_group_egress_rule.db_tool_postgres.to_port == 5432
    )
    error_message = "the db-tool group's two existing rules (443 to the VPC range, 5432 to RDS) are unchanged"
  }

  assert {
    condition     = aws_vpc_security_group_egress_rule.db_tool_s3.cidr_ipv4 != "0.0.0.0/0" && aws_vpc_security_group_egress_rule.db_tool_https.cidr_ipv4 != "0.0.0.0/0" && aws_vpc_security_group_egress_rule.db_tool_postgres.cidr_ipv4 == null
    error_message = "no rule of the db-tool group (the task that holds the master credentials) goes to 0.0.0.0/0"
  }
}
