# T-1308: staging and prod run in eu-west-1 and copy their daily backup to eu-central-1; both are the variables' defaults, so no
# region is passed below. Providers are mocked, so nothing reaches AWS. Each mock answers in its own region.

mock_provider "aws" {
  mock_resource "aws_acm_certificate" { defaults = { arn = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-00000000000a" } }
  mock_resource "aws_acm_certificate_validation" { defaults = { certificate_arn = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-00000000000a" } }
  mock_resource "aws_wafv2_web_acl" { defaults = { arn = "arn:aws:wafv2:eu-west-1:111111111111:regional/webacl/w/00000000-0000-0000-0000-00000000000a" } }
  mock_resource "aws_s3_bucket" { defaults = { region = "eu-west-1" } }
  mock_data "aws_iam_policy_document" { defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" } }
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_caller_identity" { defaults = { account_id = "111111111111" } }
  mock_data "aws_region" { defaults = { name = "eu-west-1" } }
}

mock_provider "aws" {
  alias = "edge"
  mock_resource "aws_acm_certificate" { defaults = { arn = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-00000000000e" } }
  mock_resource "aws_acm_certificate_validation" { defaults = { certificate_arn = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-00000000000e" } }
  mock_resource "aws_wafv2_web_acl" { defaults = { arn = "arn:aws:wafv2:us-east-1:111111111111:global/webacl/e/00000000-0000-0000-0000-00000000000e" } }
  mock_resource "aws_s3_bucket" { defaults = { region = "us-east-1" } }
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

mock_provider "aws" {
  alias = "dr"
  mock_data "aws_iam_policy_document" { defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" } }
  mock_data "aws_partition" { defaults = { partition = "aws", dns_suffix = "amazonaws.com" } }
  mock_data "aws_caller_identity" { defaults = { account_id = "111111111111" } }
  mock_data "aws_region" { defaults = { name = "eu-central-1" } }
}

mock_provider "aws" {
  alias = "ses"
  mock_data "aws_iam_policy_document" { defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" } }
  mock_data "aws_region" { defaults = { name = "eu-west-1" } }
}

mock_provider "aws" {
  alias = "dns"
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

# As in markets.tftest.hcl: a mocked plan has to be told what the database and alarms modules return.
override_module {
  target = module.rds
  outputs = {
    address                = "zuz.cluster-0000.eu-west-1.rds.amazonaws.com", port = 5432, database_name = "club", security_group_id = "sg-0000000000000000d"
    instance_arn           = "arn:aws:rds:eu-west-1:111111111111:db:zuz", instance_identifier = "zuz", replica_address = null
    master_user_secret_arn = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:rds-master-AbCdEf"
  }
}

override_module {
  target = module.alarms
  outputs = {
    pages_topic_arn = "arn:aws:sns:eu-west-1:111111111111:zuz-pages", tickets_topic_arn = "arn:aws:sns:eu-west-1:111111111111:zuz-tickets"
    kms_key_arn     = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    dashboard_names = ["zuz-money-path", "zuz-infrastructure"], alarm_descriptions = []
  }
}

# The backup vaults validate their key ARNs at plan time, so the two backup keys (one per region) are told what the kms module returns.
override_module {
  target  = module.kms_backup
  outputs = { key_arn = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-00000000000b", key_id = "00000000-0000-0000-0000-00000000000b", alias_name = "alias/zuz-backup" }
}

override_module {
  target  = module.kms_backup_dr
  outputs = { key_arn = "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-00000000000d", key_id = "00000000-0000-0000-0000-00000000000d", alias_name = "alias/zuz-backup-dr" }
}

variables {
  account_id              = "111111111111"
  shared_account_id       = "222222222222"
  hosted_zone_id          = "Z0000000000000000000"
  member_app_url          = "https://app.zuz.example"
  ecr_registry            = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
  preview_ecr_registry    = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
  image_tag               = "abc1234"
  locked_backup_vault_arn = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
  webhook_provider_cidrs  = ["198.51.100.0/24"]
  pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
  image_digests = {
    api     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
    console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
    migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
  }
}


# Applied alone against the mocks, as in edge-region.tftest.hcl: a mocked plan cannot know ACM's validation records.
run "staging_certificate" {
  command = apply
  module { source = "./envs/staging" }
  plan_options { target = [aws_acm_certificate.this] }
  override_resource {
    target = aws_acm_certificate.this
    values = {
      arn                       = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-00000000000a"
      domain_validation_options = [for d in ["staging.zuz.example", "*.staging.zuz.example"] : { domain_name = d, resource_record_name = "_a1.staging.zuz.example.", resource_record_type = "CNAME", resource_record_value = "_b2.acm-validations.aws." }]
    }
  }
}

run "staging_validation_records" {
  command = apply
  module { source = "./envs/staging" }
  plan_options { target = [aws_route53_record.acm_validation] }
}

run "staging_edge_certificate_is_made_in_us_east_1" {
  command = apply
  module { source = "./envs/staging" }
  plan_options { target = [aws_acm_certificate_validation.this, aws_acm_certificate_validation.edge] }
  # ACM asks for the same CNAME in every region (step 0); the edge certificate's postcondition checks it.
  override_resource {
    target = aws_acm_certificate.edge
    values = {
      arn                       = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-00000000000e"
      domain_validation_options = [for d in ["staging.zuz.example", "*.staging.zuz.example"] : { domain_name = d, resource_record_name = "_a1.staging.zuz.example.", resource_record_type = "CNAME", resource_record_value = "_b2.acm-validations.aws." }]
    }
  }

}

run "staging_defaults_to_eu_west_1_with_dr_in_eu_central_1" {
  command = plan
  module { source = "./envs/staging" }

  assert {
    condition     = var.region == "eu-west-1" && var.dr_region == "eu-central-1"
    error_message = "staging defaults to eu-west-1 with DR in eu-central-1"
  }
  assert {
    condition     = local.logs_service_principal == "logs.eu-west-1.amazonaws.com"
    error_message = "the logs KMS key trusts the CloudWatch Logs principal of eu-west-1"
  }
  assert {
    condition     = var.edge_region == "us-east-1"
    error_message = "T-1307: the edge region is unaffected"
  }
  assert {
    condition     = length(local.availability_zones) == 3 && alltrue([for z in local.availability_zones : startswith(z, var.region)])
    error_message = "the network module gets three zones of the stack region, not its us-east-1 default"
  }
}

# The daily plan's copy actions are known only after apply, so it is applied alone against the mocks (variables are not read in a
# targeted run: Terraform 1.9 crashes on it, so the literals are the defaults asserted above). The DR vault's ARN is set to what the DR
# provider's region (var.dr_region, eu-central-1 above) would give it.
run "staging_backup_copies_to_the_dr_vault_and_the_locked_vault" {
  command = apply
  module { source = "./envs/staging" }
  plan_options { target = [aws_backup_plan.daily] }
  override_resource {
    target = aws_backup_vault.dr
    values = { arn = "arn:aws:backup:eu-central-1:111111111111:backup-vault:zuz-staging-dr" }
  }

  assert {
    condition     = length(aws_backup_plan.daily.rule) == 1 && length(one(aws_backup_plan.daily.rule).copy_action) == 2
    error_message = "one daily rule with two copy actions"
  }
  assert {
    condition     = toset([for c in one(aws_backup_plan.daily.rule).copy_action : c.destination_vault_arn]) == toset([aws_backup_vault.dr.arn, "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"])
    error_message = "the daily plan copies to the DR vault and to the locked vault, and nowhere else"
  }
}

# Broken version: DR in the workload region.
run "staging_refuses_dr_region_equal_to_region" {
  command = plan
  module { source = "./envs/staging" }
  variables { dr_region = "eu-west-1" }
  expect_failures = [terraform_data.dr_region_differs]
}

# Applied alone against the mocks, as in edge-region.tftest.hcl: a mocked plan cannot know ACM's validation records.
run "prod_certificate" {
  command = apply
  module { source = "./envs/prod" }
  plan_options { target = [aws_acm_certificate.this] }
  override_resource {
    target = aws_acm_certificate.this
    values = {
      arn                       = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-00000000000a"
      domain_validation_options = [for d in ["zuz.example", "*.zuz.example"] : { domain_name = d, resource_record_name = "_a1.zuz.example.", resource_record_type = "CNAME", resource_record_value = "_b2.acm-validations.aws." }]
    }
  }
}

run "prod_validation_records" {
  command = apply
  module { source = "./envs/prod" }
  plan_options { target = [aws_route53_record.acm_validation] }
}

run "prod_edge_certificate_is_made_in_us_east_1" {
  command = apply
  module { source = "./envs/prod" }
  plan_options { target = [aws_acm_certificate_validation.this, aws_acm_certificate_validation.edge] }
  # ACM asks for the same CNAME in every region (step 0); the edge certificate's postcondition checks it.
  override_resource {
    target = aws_acm_certificate.edge
    values = {
      arn                       = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-00000000000e"
      domain_validation_options = [for d in ["zuz.example", "*.zuz.example"] : { domain_name = d, resource_record_name = "_a1.zuz.example.", resource_record_type = "CNAME", resource_record_value = "_b2.acm-validations.aws." }]
    }
  }

}

run "prod_defaults_to_eu_west_1_with_dr_in_eu_central_1" {
  command = plan
  module { source = "./envs/prod" }

  assert {
    condition     = var.region == "eu-west-1" && var.dr_region == "eu-central-1"
    error_message = "prod defaults to eu-west-1 with DR in eu-central-1"
  }
  assert {
    condition     = local.logs_service_principal == "logs.eu-west-1.amazonaws.com"
    error_message = "the logs KMS key trusts the CloudWatch Logs principal of eu-west-1"
  }
  assert {
    condition     = var.edge_region == "us-east-1"
    error_message = "T-1307: the edge region is unaffected"
  }
  assert {
    condition     = length(local.availability_zones) == 3 && alltrue([for z in local.availability_zones : startswith(z, var.region)])
    error_message = "the network module gets three zones of the stack region, not its us-east-1 default"
  }
}

# The daily plan's copy actions are known only after apply, so it is applied alone against the mocks (variables are not read in a
# targeted run: Terraform 1.9 crashes on it, so the literals are the defaults asserted above). The DR vault's ARN is set to what the DR
# provider's region (var.dr_region, eu-central-1 above) would give it.
run "prod_backup_copies_to_the_dr_vault_and_the_locked_vault" {
  command = apply
  module { source = "./envs/prod" }
  plan_options { target = [aws_backup_plan.daily] }
  override_resource {
    target = aws_backup_vault.dr
    values = { arn = "arn:aws:backup:eu-central-1:111111111111:backup-vault:zuz-prod-dr" }
  }

  assert {
    condition     = length(aws_backup_plan.daily.rule) == 1 && length(one(aws_backup_plan.daily.rule).copy_action) == 2
    error_message = "one daily rule with two copy actions"
  }
  assert {
    condition     = toset([for c in one(aws_backup_plan.daily.rule).copy_action : c.destination_vault_arn]) == toset([aws_backup_vault.dr.arn, "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"])
    error_message = "the daily plan copies to the DR vault and to the locked vault, and nowhere else"
  }
}

# Broken version: DR in the workload region.
run "prod_refuses_dr_region_equal_to_region" {
  command = plan
  module { source = "./envs/prod" }
  variables { dr_region = "eu-west-1" }
  expect_failures = [terraform_data.dr_region_differs]
}

# T-1319: images are pulled from the replica in the stack's own region. Broken version: club-shared's us-east-1 source registry.
run "staging_refuses_a_registry_outside_its_region" {
  command = plan
  module { source = "./envs/staging" }
  variables { ecr_registry = "222222222222.dkr.ecr.us-east-1.amazonaws.com" }
  expect_failures = [terraform_data.ecr_registry_in_region]
}

run "prod_refuses_a_registry_outside_its_region" {
  command = plan
  module { source = "./envs/prod" }
  variables { ecr_registry = "222222222222.dkr.ecr.us-east-1.amazonaws.com" }
  expect_failures = [terraform_data.ecr_registry_in_region]
}

# T-1319: previews pull zuz-preview/* from club-shared's source registry, which is not replicated: the preview SSM export is
# preview_ecr_registry, not ecr_registry (the eu-west-1 replica).
run "staging_preview_export_is_the_source_registry_not_the_replica" {
  command = plan
  module { source = "./envs/staging" }

  assert {
    condition     = aws_ssm_parameter.preview["ecr_registry"].value == var.preview_ecr_registry && aws_ssm_parameter.preview["ecr_registry"].value != var.ecr_registry
    error_message = "the preview stacks read the source registry, which holds zuz-preview/*, not the release replica"
  }
}

run "staging_refuses_a_preview_registry_that_is_not_a_host" {
  command = plan
  module { source = "./envs/staging" }
  variables { preview_ecr_registry = "zuz-preview" }
  expect_failures = [var.preview_ecr_registry]
}

# T-1556: the previews migrate their databases with staging's migrate task, so staging exports its family (the latest revision is run, as
# for the db-tool) and its security group beside the db-tool ones. The family is known at plan time; the group id is not.
run "staging_exports_the_migrate_task_to_the_previews" {
  command = plan
  module { source = "./envs/staging" }

  assert {
    condition     = aws_ssm_parameter.preview["migrate_task_definition"].value == "zuz-staging-migrate" && aws_ssm_parameter.preview["migrate_task_definition"].name == "/zuz/staging/preview/migrate_task_definition"
    error_message = "the preview stacks read the migrate task's family from /zuz/staging/preview/migrate_task_definition"
  }

  assert {
    condition     = contains(keys(aws_ssm_parameter.preview), "migrate_security_group_id") && aws_ssm_parameter.preview["migrate_security_group_id"].name == "/zuz/staging/preview/migrate_security_group_id"
    error_message = "the preview stacks read the migrate task's security group from /zuz/staging/preview/migrate_security_group_id"
  }

  assert {
    condition     = aws_ssm_parameter.preview["db_tool_task_definition"].value == aws_ecs_task_definition.db_tool.family && aws_ssm_parameter.preview["migrate_task_definition"].value != aws_ssm_parameter.preview["db_tool_task_definition"].value
    error_message = "the db-tool export is unchanged and is not the migrate one"
  }
}
