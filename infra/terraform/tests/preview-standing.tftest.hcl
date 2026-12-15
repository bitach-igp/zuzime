# T-1481: the standing preview API in infra/preview. One root, two shapes: var.standing = true plans the standing instance
# (APP_ENV=preview at preview.<domain>, listener priority 999, database preview_app that is never dropped, and the passkey leg on
# app.zuzime.com), and a pr_number plans the per-PR stack exactly as before (no passkey key, preview-<n>.<domain>, priority 1000 + n).
# Plan-only on mocked providers: nothing reaches AWS. A mocked apply would still run the local-exec provisioner (preview-db.sh, which
# calls AWS), so no run here applies. That is why the lifecycle of null_resource.standing_database (prevent_destroy, ignore_changes
# = [triggers], no destroy provisioner) is asserted from the source in apps/api/src/infra-contract.test.ts, and the plans below
# check the shape (counts, keys, values). The SSM values are staging-shaped (the mock's random strings are not valid ARNs).

mock_provider "aws" {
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
    defaults = { account_id = "444444444444" }
  }
}

mock_provider "aws" {
  alias = "dns"
}

mock_provider "null" {}

variables {
  image_tag          = "standing-abc1234"
  staging_account_id = "444444444444"
  shared_account_id  = "222222222222"
}

run "standing_plan_has_the_passkey_keys_the_host_and_the_priority" {
  command = plan

  module {
    source = "../preview"
  }

  variables {
    standing = true
  }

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
    target = data.aws_ssm_parameter.staging["migrate_task_definition"]
    values = { insecure_value = "zuz-staging-migrate" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["migrate_security_group_id"]
    values = { insecure_value = "sg-0000000000000000f" }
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
    condition     = alltrue([for e in [module.api.environment, module.worker.environment] : alltrue([for k, v in { PROVIDER_AUTH_PASSKEY = "webauthn", AUTH_RP_ID = "app.zuzime.com", AUTH_ORIGINS = "https://app.zuzime.com" } : try(e[k] == v, false)])])
    error_message = "T-1481: the standing api and worker get PROVIDER_AUTH_PASSKEY=webauthn, AUTH_RP_ID=app.zuzime.com and AUTH_ORIGINS=https://app.zuzime.com, exactly"
  }

  assert {
    condition     = module.api.environment["APP_ENV"] == "preview" && module.worker.environment["APP_ENV"] == "preview" && module.api.environment["PROVIDER_MODE_DEFAULT"] == "sim"
    error_message = "T-1481: the standing instance is APP_ENV=preview on simulators"
  }

  assert {
    condition     = output.hostname == "preview.staging.zuz.example" && output.preview_url == "https://preview.staging.zuz.example"
    error_message = "T-1481: the standing host is preview.<staging domain>"
  }

  assert {
    condition     = output.listener_priority == 999
    error_message = "T-1481: the standing listener rule has priority 999"
  }

  assert {
    condition     = !contains(keys(module.api.environment), "PREVIEW_PR") && !contains(keys(module.worker.environment), "PREVIEW_PR") && module.api.environment["PREVIEW_INSTANCE"] == "app"
    error_message = "T-1481: the standing instance has no PREVIEW_PR and says PREVIEW_INSTANCE=app"
  }

  assert {
    condition     = !contains(keys(local.tags), "PullRequest") && local.tags["Preview"] == "standing"
    error_message = "T-1481: the standing tags carry Preview=standing and no PullRequest"
  }

  assert {
    condition     = length(null_resource.database) == 0 && length(null_resource.standing_database) == 1
    error_message = "T-1481: the standing plan has the standing database resource and not the per-PR one"
  }

  assert {
    condition     = output.database_name == "preview_app" && output.api_service_name == "zuz-preview-app-api" && output.worker_service_name == "zuz-preview-app-worker"
    error_message = "T-1481: names are zuz-preview-app-* on database preview_app"
  }

  # T-1556: the standing database is migrated by the migrate task, in the migrate task's own group. T-1566: not once per image tag; what re-runs it is the
  # database, the task's wiring and the content of db/ and the migrate Dockerfile (db_content, a sha256 hex computed from the checkout).
  assert {
    condition = (
      null_resource.migrate.triggers["db_name"] == "preview_app" &&
      null_resource.migrate.triggers["task_definition"] == "zuz-staging-migrate" &&
      null_resource.migrate.triggers["security_group"] == "sg-0000000000000000f" &&
      null_resource.migrate.triggers["role_arn"] == "arn:aws:iam::444444444444:role/zuz-deploy"
    )
    error_message = "T-1556: the standing plan migrates preview_app with the migrate family in the migrate group, as zuz-deploy"
  }

  assert {
    condition = (
      !contains(keys(null_resource.migrate.triggers), "image_tag") &&
      can(regex("^[0-9a-f]{64}$", null_resource.migrate.triggers["db_content"])) &&
      contains(keys(null_resource.migrate.triggers), "database_id")
    )
    error_message = "T-1566: the migration is not keyed on the api/worker image tag; it carries the content hash of what the migrate image ships and the id of the database resource"
  }

  assert {
    condition     = null_resource.migrate.triggers["task_definition"] != null && !strcontains(null_resource.migrate.triggers["task_definition"], "db-tool") && null_resource.migrate.triggers["security_group"] != null && null_resource.migrate.triggers["security_group"] != "sg-0000000000000000e"
    error_message = "T-1556: the migration never runs as the db-tool task or in its group"
  }

  assert {
    condition     = contains(keys(data.aws_ssm_parameter.staging), "migrate_task_definition") && contains(keys(data.aws_ssm_parameter.staging), "migrate_security_group_id")
    error_message = "T-1556: the preview root reads the migrate task's family and group from staging's exports"
  }
}

run "standing_database_plan_is_the_same_after_the_db_tool_task_definition_changes" {
  command = plan

  module {
    source = "../preview"
  }

  variables {
    standing = true
  }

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
    target = data.aws_ssm_parameter.staging["db_tool_security_group_id"]
    values = { insecure_value = "sg-0000000000000000e" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["migrate_task_definition"]
    values = { insecure_value = "zuz-staging-migrate" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["migrate_security_group_id"]
    values = { insecure_value = "sg-0000000000000000f" }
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

  override_data {
    target = data.aws_ssm_parameter.staging["db_tool_task_definition"]
    values = { insecure_value = "arn:aws:ecs:il-central-1:444444444444:task-definition/zuz-staging-db-tool:2" }
  }

  assert {
    condition     = length(null_resource.standing_database) == 1 && length(null_resource.database) == 0
    error_message = "T-1481: a new db-tool task definition still plans exactly one standing database and no per-PR one (the lifecycle that keeps it from being replaced is asserted in infra-contract.test.ts)"
  }
}

run "per_pr_plan_is_unchanged_and_has_no_passkey_keys" {
  command = plan

  module {
    source = "../preview"
  }

  variables {
    pr_number = 123
  }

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
    target = data.aws_ssm_parameter.staging["migrate_task_definition"]
    values = { insecure_value = "zuz-staging-migrate" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["migrate_security_group_id"]
    values = { insecure_value = "sg-0000000000000000f" }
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
    condition     = alltrue([for e in [module.api.environment, module.worker.environment] : !anytrue([for k in ["PROVIDER_AUTH_PASSKEY", "AUTH_RP_ID", "AUTH_ORIGINS"] : contains(keys(e), k)])])
    error_message = "T-1481: a per-PR stack gets none of the three passkey keys"
  }

  assert {
    condition     = output.hostname == "preview-123.staging.zuz.example" && output.database_name == "preview_123" && output.api_service_name == "zuz-preview-123-api"
    error_message = "T-1481: a per-PR stack keeps preview-<n>.<domain>, preview_<n> and zuz-preview-<n>-*"
  }

  assert {
    condition     = output.listener_priority == 1123
    error_message = "T-1481: a per-PR listener rule keeps priority 1000 + n"
  }

  assert {
    condition     = module.api.environment["PREVIEW_PR"] == "123" && module.api.environment["APP_ENV"] == "preview" && !contains(keys(module.api.environment), "PREVIEW_INSTANCE")
    error_message = "T-1481: a per-PR stack keeps PREVIEW_PR and has no PREVIEW_INSTANCE"
  }

  assert {
    condition     = local.tags["PullRequest"] == "123" && !contains(keys(local.tags), "Preview")
    error_message = "T-1481: a per-PR stack keeps the PullRequest tag"
  }

  assert {
    condition     = length(null_resource.database) == 1 && length(null_resource.standing_database) == 0
    error_message = "T-1481: a per-PR plan has one per-PR database and no standing one"
  }

  # T-1556: a per-PR database is migrated too, with its own name, in the same migrate group.
  assert {
    condition = (
      null_resource.migrate.triggers["db_name"] == "preview_123" &&
      null_resource.migrate.triggers["task_definition"] == "zuz-staging-migrate" &&
      null_resource.migrate.triggers["security_group"] == "sg-0000000000000000f" &&
      !contains(keys(null_resource.migrate.triggers), "image_tag") &&
      can(regex("^[0-9a-f]{64}$", null_resource.migrate.triggers["db_content"]))
    )
    error_message = "T-1556, T-1566: a per-PR plan migrates preview_<n> with the migrate family in the migrate group, keyed on the db content and not on the image tag"
  }
}

run "standing_with_a_pr_number_is_refused" {
  command = plan

  module {
    source = "../preview"
  }

  variables {
    standing  = true
    pr_number = 123
  }

  expect_failures = [var.standing]
}

run "per_pr_without_a_pr_number_is_refused" {
  command = plan

  module {
    source = "../preview"
  }

  variables {
    standing = false
  }

  expect_failures = [var.standing]
}

run "a_pr_number_out_of_range_is_still_refused" {
  command = plan

  module {
    source = "../preview"
  }

  variables {
    pr_number = 49000
  }

  expect_failures = [var.pr_number]
}

# T-1534 SP5: the standing instance runs the images of its own repositories, zuz-preview-standing/<app>, which only zuz-github-preview-app
# can push to; a per-PR stack keeps zuz-preview/<app>. A standing-<sha> tag planted in zuz-preview by a pull-request job is never run.

run "standing_runs_the_images_of_the_standing_repositories" {
  command = plan

  module {
    source = "../preview"
  }

  variables {
    standing = true
  }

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
    target = data.aws_ssm_parameter.staging["migrate_task_definition"]
    values = { insecure_value = "zuz-staging-migrate" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["migrate_security_group_id"]
    values = { insecure_value = "sg-0000000000000000f" }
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
    condition     = startswith(module.api.image, "222222222222.dkr.ecr.il-central-1.amazonaws.com/zuz-preview-standing/api:") && startswith(module.worker.image, "222222222222.dkr.ecr.il-central-1.amazonaws.com/zuz-preview-standing/worker:") && endswith(module.api.image, ":standing-abc1234") && endswith(module.worker.image, ":standing-abc1234")
    error_message = "with standing = true both task definitions' images start <registry>/zuz-preview-standing/<app>: and carry the image tag"
  }
}

run "per_pr_runs_the_images_of_the_preview_repositories" {
  command = plan

  module {
    source = "../preview"
  }

  variables {
    pr_number = 123
  }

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
    target = data.aws_ssm_parameter.staging["migrate_task_definition"]
    values = { insecure_value = "zuz-staging-migrate" }
  }

  override_data {
    target = data.aws_ssm_parameter.staging["migrate_security_group_id"]
    values = { insecure_value = "sg-0000000000000000f" }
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
    condition     = startswith(module.api.image, "222222222222.dkr.ecr.il-central-1.amazonaws.com/zuz-preview/api:") && startswith(module.worker.image, "222222222222.dkr.ecr.il-central-1.amazonaws.com/zuz-preview/worker:")
    error_message = "with a PR number both task definitions' images start <registry>/zuz-preview/<app>:"
  }
}
