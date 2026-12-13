# T-0019 (part 4a of T-0076): the four modules that create IAM roles for envs/staging, envs/prod and infra/preview
# (ecs-service, migrate-task, network, rds) take an optional permissions boundary and put it on every role they create.
# The variable defaults to null (asserted per module below); T-0039 creates the boundary policy in envs/staging and passes it to every
# module there, and T-1314 does the same in envs/prod with zuz-prod-boundary (both asserted below on whole-root plans). infra/preview already names staging's boundary,
# arn:aws:iam::<staging_account_id>:policy/zuz-deploy-boundary, on its api and worker roles. Providers are mocked and every
# run is a plan (or, for the ACM certificate the roots need first, an apply against the mocks), so nothing reaches AWS.

mock_provider "aws" {
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:il-central-1:111111111111:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:il-central-1:111111111111:certificate/00000000-0000-0000-0000-000000000000" }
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
    defaults = { account_id = "111111111111" }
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
    defaults = { account_id = "111111111111" }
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
    defaults = { account_id = "111111111111" }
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
    defaults = { account_id = "111111111111" }
  }
}

# infra/preview creates the PR's database with a null_resource; its provisioners do not run in a plan.
mock_provider "null" {}

# ---- modules/ecs-service: execution and task ----------------------------------------------------

run "ecs_service_puts_the_boundary_on_both_roles" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    name                     = "zuz-test-api"
    cluster_arn              = "arn:aws:ecs:il-central-1:111111111111:cluster/zuz-test"
    cluster_name             = "zuz-test"
    vpc_id                   = "vpc-00000000000000000"
    subnet_ids               = ["subnet-0000000000000000a", "subnet-0000000000000000b"]
    image                    = "111111111111.dkr.ecr.il-central-1.amazonaws.com/zuz/api:test"
    log_kms_key_arn          = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    permissions_boundary_arn = "arn:aws:iam::111111111111:policy/zuz-deploy-boundary"
  }

  assert {
    condition     = aws_iam_role.execution.permissions_boundary == "arn:aws:iam::111111111111:policy/zuz-deploy-boundary" && aws_iam_role.task.permissions_boundary == "arn:aws:iam::111111111111:policy/zuz-deploy-boundary"
    error_message = "T-0019: ecs-service must put the boundary on its execution and task roles"
  }

  assert {
    condition     = output.iam_role_permissions_boundaries == { execution = "arn:aws:iam::111111111111:policy/zuz-deploy-boundary", task = "arn:aws:iam::111111111111:policy/zuz-deploy-boundary" }
    error_message = "T-0019: ecs-service reports the boundary of each role it creates"
  }
}

run "ecs_service_without_a_boundary_sets_none" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    name            = "zuz-test-api"
    cluster_arn     = "arn:aws:ecs:il-central-1:111111111111:cluster/zuz-test"
    cluster_name    = "zuz-test"
    vpc_id          = "vpc-00000000000000000"
    subnet_ids      = ["subnet-0000000000000000a", "subnet-0000000000000000b"]
    image           = "111111111111.dkr.ecr.il-central-1.amazonaws.com/zuz/api:test"
    log_kms_key_arn = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
  }

  assert {
    condition     = aws_iam_role.execution.permissions_boundary == null && aws_iam_role.task.permissions_boundary == null
    error_message = "T-0019: without permissions_boundary_arn, ecs-service's roles have no boundary"
  }

  assert {
    condition     = toset(keys(output.iam_role_permissions_boundaries)) == toset(["execution", "task"]) && alltrue([for b in values(output.iam_role_permissions_boundaries) : b == null])
    error_message = "T-0019: ecs-service reports no boundary on either role"
  }
}

run "ecs_service_refuses_a_role_arn_as_boundary" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    name                     = "zuz-test-api"
    cluster_arn              = "arn:aws:ecs:il-central-1:111111111111:cluster/zuz-test"
    cluster_name             = "zuz-test"
    vpc_id                   = "vpc-00000000000000000"
    subnet_ids               = ["subnet-0000000000000000a", "subnet-0000000000000000b"]
    image                    = "111111111111.dkr.ecr.il-central-1.amazonaws.com/zuz/api:test"
    log_kms_key_arn          = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    permissions_boundary_arn = "arn:aws:iam::111111111111:role/zuz-deploy"
  }

  expect_failures = [var.permissions_boundary_arn]
}

run "ecs_service_refuses_a_bare_policy_name_as_boundary" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    name                     = "zuz-test-api"
    cluster_arn              = "arn:aws:ecs:il-central-1:111111111111:cluster/zuz-test"
    cluster_name             = "zuz-test"
    vpc_id                   = "vpc-00000000000000000"
    subnet_ids               = ["subnet-0000000000000000a", "subnet-0000000000000000b"]
    image                    = "111111111111.dkr.ecr.il-central-1.amazonaws.com/zuz/api:test"
    log_kms_key_arn          = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    permissions_boundary_arn = "zuz-deploy-boundary"
  }

  expect_failures = [var.permissions_boundary_arn]
}

# An empty account id is what infra/preview would compose from an unset staging_account_id.
run "ecs_service_refuses_a_policy_arn_without_an_account" {
  command = plan

  module {
    source = "./modules/ecs-service"
  }

  variables {
    name                     = "zuz-test-api"
    cluster_arn              = "arn:aws:ecs:il-central-1:111111111111:cluster/zuz-test"
    cluster_name             = "zuz-test"
    vpc_id                   = "vpc-00000000000000000"
    subnet_ids               = ["subnet-0000000000000000a", "subnet-0000000000000000b"]
    image                    = "111111111111.dkr.ecr.il-central-1.amazonaws.com/zuz/api:test"
    log_kms_key_arn          = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    permissions_boundary_arn = "arn:aws:iam:::policy/zuz-deploy-boundary"
  }

  expect_failures = [var.permissions_boundary_arn]
}

# ---- modules/migrate-task: execution ----------------------------------------------------------

run "migrate_task_puts_the_boundary_on_its_role" {
  command = plan

  module {
    source = "./modules/migrate-task"
  }

  variables {
    name                  = "zuz-test-migrate"
    vpc_id                = "vpc-00000000000000000"
    subnet_ids            = ["subnet-0000000000000000a", "subnet-0000000000000000b"]
    vpc_cidr              = "10.10.0.0/16"
    image                 = "111111111111.dkr.ecr.il-central-1.amazonaws.com/zuz/migrate:test"
    rds_security_group_id = "sg-0000000000000000a"
    rds_address           = "db.test.internal"
    rds_port              = 5432
    database_name         = "club"
    master_secret_arn     = "arn:aws:secretsmanager:il-central-1:111111111111:secret:rds!db-master-AbCdEf"
    secrets = {
      DB_APP_PASSWORD = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/test/db-app-password-AbCdEf"
    }
    rds_kms_key_arn          = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000001"
    secret_kms_key_arns      = ["arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000002"]
    log_kms_key_arn          = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000003"
    permissions_boundary_arn = "arn:aws:iam::111111111111:policy/zuz-deploy-boundary"
  }

  assert {
    condition     = aws_iam_role.execution.permissions_boundary == "arn:aws:iam::111111111111:policy/zuz-deploy-boundary"
    error_message = "T-0019: migrate-task must put the boundary on its execution role"
  }

  assert {
    condition     = output.iam_role_permissions_boundaries == { execution = "arn:aws:iam::111111111111:policy/zuz-deploy-boundary" }
    error_message = "T-0019: migrate-task reports the boundary of the one role it creates"
  }
}

run "migrate_task_without_a_boundary_sets_none" {
  command = plan

  module {
    source = "./modules/migrate-task"
  }

  variables {
    name                  = "zuz-test-migrate"
    vpc_id                = "vpc-00000000000000000"
    subnet_ids            = ["subnet-0000000000000000a", "subnet-0000000000000000b"]
    vpc_cidr              = "10.10.0.0/16"
    image                 = "111111111111.dkr.ecr.il-central-1.amazonaws.com/zuz/migrate:test"
    rds_security_group_id = "sg-0000000000000000a"
    rds_address           = "db.test.internal"
    rds_port              = 5432
    database_name         = "club"
    master_secret_arn     = "arn:aws:secretsmanager:il-central-1:111111111111:secret:rds!db-master-AbCdEf"
    secrets = {
      DB_APP_PASSWORD = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/test/db-app-password-AbCdEf"
    }
    rds_kms_key_arn     = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000001"
    secret_kms_key_arns = ["arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000002"]
    log_kms_key_arn     = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000003"
  }

  assert {
    condition     = aws_iam_role.execution.permissions_boundary == null && keys(output.iam_role_permissions_boundaries) == ["execution"] && output.iam_role_permissions_boundaries["execution"] == null
    error_message = "T-0019: without permissions_boundary_arn, migrate-task's role has no boundary"
  }
}

run "migrate_task_refuses_a_non_policy_arn" {
  command = plan

  module {
    source = "./modules/migrate-task"
  }

  variables {
    name                  = "zuz-test-migrate"
    vpc_id                = "vpc-00000000000000000"
    subnet_ids            = ["subnet-0000000000000000a", "subnet-0000000000000000b"]
    vpc_cidr              = "10.10.0.0/16"
    image                 = "111111111111.dkr.ecr.il-central-1.amazonaws.com/zuz/migrate:test"
    rds_security_group_id = "sg-0000000000000000a"
    rds_address           = "db.test.internal"
    rds_port              = 5432
    database_name         = "club"
    master_secret_arn     = "arn:aws:secretsmanager:il-central-1:111111111111:secret:rds!db-master-AbCdEf"
    secrets = {
      DB_APP_PASSWORD = "arn:aws:secretsmanager:il-central-1:111111111111:secret:zuz/test/db-app-password-AbCdEf"
    }
    rds_kms_key_arn          = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000001"
    secret_kms_key_arns      = ["arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000002"]
    log_kms_key_arn          = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000003"
    permissions_boundary_arn = "arn:aws:iam::111111111111:policy/"
  }

  expect_failures = [var.permissions_boundary_arn]
}

# ---- modules/network: flow --------------------------------------------------------------------

run "network_puts_the_boundary_on_its_role" {
  command = plan

  module {
    source = "./modules/network"
  }

  variables {
    name                     = "zuz-test"
    cidr                     = "10.0.0.0/16"
    log_kms_key_arn          = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    permissions_boundary_arn = "arn:aws-us-gov:iam::111111111111:policy/zuz/zuz-deploy-boundary"
  }

  assert {
    condition     = aws_iam_role.flow.permissions_boundary == "arn:aws-us-gov:iam::111111111111:policy/zuz/zuz-deploy-boundary" && output.iam_role_permissions_boundaries == { flow = "arn:aws-us-gov:iam::111111111111:policy/zuz/zuz-deploy-boundary" }
    error_message = "T-0019: network must put the boundary (any partition, any policy path) on its flow-log role"
  }
}

run "network_without_a_boundary_sets_none" {
  command = plan

  module {
    source = "./modules/network"
  }

  variables {
    name            = "zuz-test"
    cidr            = "10.0.0.0/16"
    log_kms_key_arn = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
  }

  assert {
    condition     = aws_iam_role.flow.permissions_boundary == null && keys(output.iam_role_permissions_boundaries) == ["flow"] && output.iam_role_permissions_boundaries["flow"] == null
    error_message = "T-0019: without permissions_boundary_arn, network's role has no boundary"
  }
}

run "network_refuses_a_managed_policy_arn_of_another_service" {
  command = plan

  module {
    source = "./modules/network"
  }

  variables {
    name                     = "zuz-test"
    cidr                     = "10.0.0.0/16"
    log_kms_key_arn          = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    permissions_boundary_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
  }

  expect_failures = [var.permissions_boundary_arn]
}

# ---- modules/rds: monitoring ------------------------------------------------------------------

run "rds_puts_the_boundary_on_its_role" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    name                     = "zuz-test"
    vpc_id                   = "vpc-00000000000000000"
    subnet_ids               = ["subnet-0000000000000000a", "subnet-0000000000000000b", "subnet-0000000000000000c"]
    kms_key_arn              = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    permissions_boundary_arn = "arn:aws:iam::111111111111:policy/zuz-deploy-boundary"
  }

  assert {
    condition     = aws_iam_role.monitoring.permissions_boundary == "arn:aws:iam::111111111111:policy/zuz-deploy-boundary" && output.iam_role_permissions_boundaries == { monitoring = "arn:aws:iam::111111111111:policy/zuz-deploy-boundary" }
    error_message = "T-0019: rds must put the boundary on its enhanced-monitoring role"
  }
}

run "rds_without_a_boundary_sets_none" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    name        = "zuz-test"
    vpc_id      = "vpc-00000000000000000"
    subnet_ids  = ["subnet-0000000000000000a", "subnet-0000000000000000b", "subnet-0000000000000000c"]
    kms_key_arn = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
  }

  assert {
    condition     = aws_iam_role.monitoring.permissions_boundary == null && keys(output.iam_role_permissions_boundaries) == ["monitoring"] && output.iam_role_permissions_boundaries["monitoring"] == null
    error_message = "T-0019: without permissions_boundary_arn, rds's role has no boundary"
  }
}

run "rds_refuses_a_policy_arn_with_a_short_account" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    name                     = "zuz-test"
    vpc_id                   = "vpc-00000000000000000"
    subnet_ids               = ["subnet-0000000000000000a", "subnet-0000000000000000b", "subnet-0000000000000000c"]
    kms_key_arn              = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    permissions_boundary_arn = "arn:aws:iam::11111111111:policy/zuz-deploy-boundary"
  }

  expect_failures = [var.permissions_boundary_arn]
}

# ---- infra/preview: the api and worker roles carry staging's boundary ---------------------------

run "preview_puts_staging_boundary_on_the_api_and_worker_roles" {
  command = plan

  module {
    source = "../preview"
  }

  variables {
    pr_number          = 42
    image_tag          = "pr-42-abc1234"
    staging_account_id = "444444444444"
    shared_account_id  = "222222222222"
  }

  # Everything about staging is read from SSM (the parameters envs/staging exports); the mock's random strings are not
  # valid ARNs, ids or lists, so each one is given a staging-shaped value.
  override_data {
    target = data.aws_ssm_parameter.staging["cluster_arn"]
    values = { insecure_value = "arn:aws:ecs:il-central-1:444444444444:cluster/zuz-staging" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["cluster_name"]
    values = { insecure_value = "zuz-staging" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["vpc_id"]
    values = { insecure_value = "vpc-00000000000000000" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["private_subnet_ids"]
    values = { insecure_value = "subnet-0000000000000000a,subnet-0000000000000000b" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["https_listener_arn"]
    values = { insecure_value = "arn:aws:elasticloadbalancing:il-central-1:444444444444:listener/app/zuz-staging/0000000000000000/0000000000000000" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["alb_security_group_id"]
    values = { insecure_value = "sg-0000000000000000a" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["alb_dns_name"]
    values = { insecure_value = "zuz-staging-0000000000.il-central-1.elb.amazonaws.com" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["alb_zone_id"]
    values = { insecure_value = "Z0000000000000000000A" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["rds_security_group_id"]
    values = { insecure_value = "sg-0000000000000000d" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["rds_address"]
    values = { insecure_value = "zuz.cluster-0000.il-central-1.rds.amazonaws.com" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["rds_port"]
    values = { insecure_value = "5432" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["log_kms_key_arn"]
    values = { insecure_value = "arn:aws:kms:il-central-1:444444444444:key/00000000-0000-0000-0000-000000000001" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["secrets_kms_key_arn"]
    values = { insecure_value = "arn:aws:kms:il-central-1:444444444444:key/00000000-0000-0000-0000-000000000002" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["db_app_password_secret_arn"]
    values = { insecure_value = "arn:aws:secretsmanager:il-central-1:444444444444:secret:zuz/staging/db-app-password-AbCdEf" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["jwt_signing_key_secret_arn"]
    values = { insecure_value = "arn:aws:secretsmanager:il-central-1:444444444444:secret:zuz/staging/jwt-signing-key-AbCdEf" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["pii_data_key_secret_arn"]
    values = { insecure_value = "arn:aws:secretsmanager:il-central-1:444444444444:secret:zuz/staging/pii-data-key-AbCdEf" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["pii_index_key_secret_arn"]
    values = { insecure_value = "arn:aws:secretsmanager:il-central-1:444444444444:secret:zuz/staging/pii-index-key-AbCdEf" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["staff_jwks_secret_arn"]
    values = { insecure_value = "arn:aws:secretsmanager:il-central-1:444444444444:secret:zuz/staging/staff-jwks-AbCdEf" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["db_tool_task_definition"]
    values = { insecure_value = "arn:aws:ecs:il-central-1:444444444444:task-definition/zuz-staging-db-tool:1" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["db_tool_security_group_id"]
    values = { insecure_value = "sg-0000000000000000e" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["ecr_registry"]
    values = { insecure_value = "222222222222.dkr.ecr.il-central-1.amazonaws.com" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["hosted_zone_id"]
    values = { insecure_value = "Z0000000000000000000" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["domain"]
    values = { insecure_value = "staging.zuz.example" }
  }

  assert {
    condition     = !anytrue([for k in keys(data.aws_ssm_parameter.staging) : strcontains(lower(k), join("", ["tem", "poral"]))])
    error_message = "T-1479: the preview root's SSM reads carries nothing about the removed workflow engine"
  }

  assert {
    condition     = contains(keys(data.aws_ssm_parameter.staging), "db_app_password_secret_arn") && contains(keys(data.aws_ssm_parameter.staging), "domain")
    error_message = "T-1479 positive control: the preview root's SSM reads still carries db_app_password_secret_arn and domain"
  }

  assert {
    condition     = module.api.iam_role_permissions_boundaries == { execution = "arn:aws:iam::444444444444:policy/zuz-deploy-boundary", task = "arn:aws:iam::444444444444:policy/zuz-deploy-boundary" }
    error_message = "T-0019: the preview api's execution and task roles carry staging's zuz-deploy-boundary"
  }

  assert {
    condition     = module.worker.iam_role_permissions_boundaries == { execution = "arn:aws:iam::444444444444:policy/zuz-deploy-boundary", task = "arn:aws:iam::444444444444:policy/zuz-deploy-boundary" }
    error_message = "T-0019: the preview worker's execution and task roles carry staging's zuz-deploy-boundary"
  }
}

# ---- envs/staging: every module role bounded (T-0039); envs/prod: every module role bounded (T-1314) --------

# A real plan knows the database's security group from state; the services' count on it needs a known id. markets.tftest.hcl
# overrides the whole rds module for this, which would hide its monitoring role. Here each root's first run applies the group
# (with the certificate) against the mocks, with this id, so the plan that follows reads it from state, as a real plan would.
override_resource {
  target = module.rds.aws_security_group.this
  values = {
    id = "sg-0000000000000000d"
  }
}

# T-0039: envs/staging now creates its boundary and passes it to every module; a real apply knows its ARN.
override_resource {
  target = aws_iam_policy.deploy_boundary
  values = {
    arn = "arn:aws:iam::111111111111:policy/zuz-deploy-boundary"
  }
}

run "staging_certificate_and_database_group" {
  command = apply

  module {
    source = "./envs/staging"
  }

  variables {
    account_id              = "111111111111"
    shared_account_id       = "222222222222"
    hosted_zone_id          = "Z0000000000000000000"
    ecr_registry            = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
    preview_ecr_registry    = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
    image_tag               = "abc1234"
    image_digests           = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
    admin_oidc_issuer       = "https://identitycenter.example/oidc"
    admin_oidc_client_id    = "zuz-admin"
    admin_oidc_jwks_url     = "https://identitycenter.example/oidc/keys"
    pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
  }

  plan_options {
    target = [aws_acm_certificate.this, module.rds.aws_security_group.this, aws_iam_policy.deploy_boundary]
  }
}

run "staging_module_roles_carry_staging_boundary" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    account_id              = "111111111111"
    shared_account_id       = "222222222222"
    hosted_zone_id          = "Z0000000000000000000"
    ecr_registry            = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
    preview_ecr_registry    = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
    image_tag               = "abc1234"
    image_digests           = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
    admin_oidc_issuer       = "https://identitycenter.example/oidc"
    admin_oidc_client_id    = "zuz-admin"
    admin_oidc_jwks_url     = "https://identitycenter.example/oidc/keys"
    pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
    markets                 = ["il", "us"]
  }

  assert {
    condition     = !anytrue([for k in keys(local.preview_exports) : strcontains(lower(k), join("", ["tem", "poral"]))])
    error_message = "T-1479: envs/staging's preview exports carries nothing about the removed workflow engine"
  }

  assert {
    condition     = contains(keys(local.preview_exports), "db_app_password_secret_arn") && contains(keys(local.preview_exports), "domain")
    error_message = "T-1479 positive control: envs/staging's preview exports still carries db_app_password_secret_arn and domain"
  }

  assert {
    condition = alltrue(flatten([
      for m in concat(
        [module.network, module.rds, module.migrate, module.admin, module.console],
        values(module.api), values(module.jit), values(module.worker),
      ) : [for b in values(m.iam_role_permissions_boundaries) : b == "arn:aws:iam::111111111111:policy/zuz-deploy-boundary"]
    ]))
    error_message = "T-0039: envs/staging passes its zuz-deploy-boundary to every module role (tests/staging-iam-boundary.tftest.hcl has the rest)"
  }

  assert {
    condition     = length(flatten([for m in concat([module.network, module.rds, module.migrate, module.admin, module.console], values(module.api), values(module.jit), values(module.worker)) : keys(m.iam_role_permissions_boundaries)])) == 3 + 2 * 2 + 3 * 2 * 2
    error_message = "T-0019: the staging assertion covers every module role (flow, monitoring, migrate execution, and two per service)"
  }
}

run "prod_certificate_and_database_group" {
  command = apply

  module {
    source = "./envs/prod"
  }

  variables {
    account_id              = "333333333333"
    shared_account_id       = "222222222222"
    hosted_zone_id          = "Z0000000000000000000"
    ecr_registry            = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
    image_tag               = "abc1234"
    image_digests           = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
    webhook_provider_cidrs  = ["198.51.100.0/24"]
    admin_oidc_issuer       = "https://identitycenter.example/oidc"
    admin_oidc_client_id    = "zuz-admin"
    admin_oidc_jwks_url     = "https://identitycenter.example/oidc/keys"
    pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
  }

  plan_options {
    target = [aws_acm_certificate.this, module.rds.aws_security_group.this, aws_iam_policy.deploy_boundary, aws_iam_policy.service_role_boundary]
  }

  # A real apply knows the boundary's ARN; prod's is in prod's account (the file-level override above is staging's).
  override_resource {
    target = aws_iam_policy.deploy_boundary
    values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-boundary" }
  }

  # T-1401: the second prod boundary, for the two service roles.
  override_resource {
    target = aws_iam_policy.service_role_boundary
    values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary" }
  }
}

run "prod_module_roles_carry_prod_boundary" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    account_id              = "333333333333"
    shared_account_id       = "222222222222"
    hosted_zone_id          = "Z0000000000000000000"
    ecr_registry            = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
    image_tag               = "abc1234"
    image_digests           = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
    webhook_provider_cidrs  = ["198.51.100.0/24"]
    admin_oidc_issuer       = "https://identitycenter.example/oidc"
    admin_oidc_client_id    = "zuz-admin"
    admin_oidc_jwks_url     = "https://identitycenter.example/oidc/keys"
    pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
    markets                 = ["il", "us"]
  }

  assert {
    condition = alltrue(flatten([
      for m in concat(
        [module.network, module.migrate, module.admin, module.console],
        values(module.api), values(module.jit), values(module.worker),
      ) : [for b in values(m.iam_role_permissions_boundaries) : b == "arn:aws:iam::333333333333:policy/zuz-prod-boundary"]
    ]))
    error_message = "T-1314: envs/prod passes its zuz-prod-boundary to every module role but RDS monitoring (tests/prod-iam-boundary.tftest.hcl has the rest)"
  }

  # T-1401: which role carries which boundary. RDS Enhanced Monitoring and the backup role carry the service-role boundary (they need what
  # zuz-prod-boundary's allow-list and fences refuse); zuz-deploy and zuz-break-glass carry none.
  assert {
    condition = module.rds.iam_role_permissions_boundaries == { monitoring = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary" } && alltrue([
      for k, b in {
        flow          = module.network.iam_role_permissions_boundaries["flow"], migrate = module.migrate.iam_role_permissions_boundaries["execution"],
        api_execution = module.api["il"].iam_role_permissions_boundaries["execution"], api_task = module.api["il"].iam_role_permissions_boundaries["task"],
        worker_task   = module.worker["us"].iam_role_permissions_boundaries["task"], admin_execution = module.admin.iam_role_permissions_boundaries["execution"],
      } : b == "arn:aws:iam::333333333333:policy/zuz-prod-boundary"
    ])
    error_message = "T-1401: RDS monitoring carries zuz-prod-service-role-boundary; the network, migrate, api, worker and admin roles carry zuz-prod-boundary"
  }

  assert {
    condition     = length(flatten([for m in concat([module.network, module.rds, module.migrate, module.admin, module.console], values(module.api), values(module.jit), values(module.worker)) : keys(m.iam_role_permissions_boundaries)])) == 3 + 2 * 2 + 3 * 2 * 2
    error_message = "T-0019: the prod assertion covers every module role (flow, monitoring, migrate execution, and two per service)"
  }

  assert {
    condition     = aws_iam_role.backup.permissions_boundary == "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary" && aws_iam_role.deploy.permissions_boundary == null
    error_message = "T-1401: the backup role carries zuz-prod-service-role-boundary; zuz-deploy carries none (the explicit denies guard it; tests/prod-iam-boundary.tftest.hcl covers zuz-break-glass)"
  }
}
