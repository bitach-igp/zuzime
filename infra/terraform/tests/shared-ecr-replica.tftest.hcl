# T-1319: the release repositories (zuz/*) replicate from club-shared's registry to var.ecr_replica_region (eu-west-1), into
# repositories a second module.ecr created first (same Denies, pull, describe and immutability as the source, a key in that region).
# Previews are not replicated. Nothing reaches AWS.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "us-east-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111", arn = "arn:aws:sts::111111111111:assumed-role/admin/test" }
  }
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

mock_provider "aws" {
  alias = "vault"
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111", arn = "arn:aws:sts::111111111111:assumed-role/admin/test" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-000000000002" }
  }
  mock_resource "aws_backup_vault" {
    defaults = { arn = "arn:aws:backup:eu-central-1:111111111111:backup-vault:zuz-locked" }
  }
}

mock_provider "aws" {
  alias = "ecr_replica"
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111", arn = "arn:aws:sts::111111111111:assumed-role/admin/test" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000003" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:eu-west-1:111111111111:repository/zuz/api" }
  }
}

override_resource {
  target = aws_organizations_organization.this
  values = { id = "o-test000000", roots = [{ id = "r-test", arn = "arn:aws:organizations::111111111111:root/o-test000000/r-test", name = "Root", policy_types = [] }] }
}

override_resource {
  target = aws_organizations_account.member["staging"]
  values = { id = "444444444444" }
}

variables {
  shared_account_id         = "111111111111"
  github_repository         = "acme/club"
  github_repository_subject = "acme@7/club@9"
  dmarc_report_address      = "dmarc@zuz.test"
  root_domain               = "zuz.test"
  prod_account_id           = "555555555555"
  pager_endpoint            = "https://pager.example.test/events"
  member_accounts = {
    staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
  }
}

run "shared_organization" {
  command = apply

  module {
    source = "./envs/shared"
  }

  plan_options {
    target = [aws_organizations_organization.this, aws_organizations_account.member]
  }
}

run "replication_to_the_replica_region_for_release_repositories_only" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = var.ecr_replica_region == "eu-west-1" && contains(var.allowed_regions, var.ecr_replica_region) && var.ecr_replica_region != var.region
    error_message = "ecr_replica_region defaults to eu-west-1, inside allowed_regions and not club-shared's region"
  }

  assert {
    condition     = length(aws_ecr_replication_configuration.this.replication_configuration) == 1 && length(one(aws_ecr_replication_configuration.this.replication_configuration).rule) == 1
    error_message = "one replication configuration with one rule"
  }

  assert {
    condition = (
      one(one(one(aws_ecr_replication_configuration.this.replication_configuration).rule).destination).region == var.ecr_replica_region &&
      one(one(one(aws_ecr_replication_configuration.this.replication_configuration).rule).destination).registry_id == var.shared_account_id
    )
    error_message = "the rule's only destination is club-shared's own account in the replica region"
  }

  # A filter of "*" (or "zuz-preview/") would replicate previews: the filter is exactly the release prefix, matched as a prefix.
  assert {
    condition = (
      one(one(one(aws_ecr_replication_configuration.this.replication_configuration).rule).repository_filter).filter == "zuz/" &&
      one(one(one(aws_ecr_replication_configuration.this.replication_configuration).rule).repository_filter).filter_type == "PREFIX_MATCH" &&
      !startswith("zuz-preview/api", one(one(one(aws_ecr_replication_configuration.this.replication_configuration).rule).repository_filter).filter)
    )
    error_message = "only zuz/ is replicated: the filter is the release prefix and matches no zuz-preview/ repository"
  }
}

run "replica_repositories_carry_the_source_policies" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = toset(keys(module.ecr_replica.release_repository_arns)) == toset(var.ecr_repositories) && length(module.ecr_replica.preview_repository_arns) == 0
    error_message = "the replica has the same release repositories and no preview repository"
  }

  # Every statement of the source's release policy is in the replica's, unchanged, but for ecr:ReplicateImage moving to its own statement.
  assert {
    condition = (
      [for s in module.ecr.repository_policy_statements["release"] : s if s.sid != "PushOnlyByNamedRoles"] ==
      [for s in module.ecr_replica.repository_policy_statements["release"] : s if !contains(["PushOnlyByNamedRoles", "ReplicateOnlyByNamedRoles"], s.sid)]
    )
    error_message = "the replica's admin Deny, pull and describe statements equal the source's"
  }

  # Broken version: a replica missing the push Deny (or with its condition changed) differs here.
  assert {
    condition = (
      length([for s in module.ecr_replica.repository_policy_statements["release"] : s if s.sid == "PushOnlyByNamedRoles" && s.effect == "Deny"]) == 1 &&
      one([for s in module.ecr_replica.repository_policy_statements["release"] : s if s.sid == "PushOnlyByNamedRoles"]).conditions == one([for s in module.ecr.repository_policy_statements["release"] : s if s.sid == "PushOnlyByNamedRoles"]).conditions &&
      toset(concat(
        one([for s in module.ecr_replica.repository_policy_statements["release"] : s if s.sid == "PushOnlyByNamedRoles"]).actions,
        one([for s in module.ecr_replica.repository_policy_statements["release"] : s if s.sid == "ReplicateOnlyByNamedRoles"]).actions
      )) == toset(one([for s in module.ecr.repository_policy_statements["release"] : s if s.sid == "PushOnlyByNamedRoles"]).actions)
    )
    error_message = "the replica keeps the source's push Deny for the same actions and the same exception, ecr:ReplicateImage aside"
  }

  # The source keeps today's policy: no replication exception.
  assert {
    condition     = length([for s in module.ecr.repository_policy_statements["release"] : s if s.sid == "ReplicateOnlyByNamedRoles"]) == 0 && length(module.ecr.repository_policy_statements["release"]) == 4
    error_message = "the source's release policy is unchanged: push Deny, admin Deny, pull, describe"
  }

  # The replication role (composed, no account literal) is excepted for ecr:ReplicateImage alone.
  assert {
    condition = (
      jsonencode(one(one([for s in module.ecr_replica.repository_policy_statements["release"] : s if s.sid == "ReplicateOnlyByNamedRoles"]).conditions).values) ==
      jsonencode(sort([local.release_role_arn, "arn:aws:iam::${var.shared_account_id}:role/aws-service-role/replication.ecr.amazonaws.com/AWSServiceRoleForECRReplication"])) &&
      jsonencode(one([for s in module.ecr_replica.repository_policy_statements["release"] : s if s.sid == "ReplicateOnlyByNamedRoles"]).actions) == jsonencode(["ecr:ReplicateImage"])
    )
    error_message = "the replication service-linked role may replicate and do nothing else"
  }

}

run "replica_registry_output_is_composed" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = output.ecr_replica_registry == "${var.shared_account_id}.dkr.ecr.${var.ecr_replica_region}.amazonaws.com" && output.ecr_replica_registry == "111111111111.dkr.ecr.eu-west-1.amazonaws.com"
    error_message = "ecr_replica_registry is <shared>.dkr.ecr.<replica region>.<dns suffix>"
  }
}

# Broken version: a replica region outside allowed_regions, or club-shared's own, fails the plan.
run "replica_region_outside_allowed_regions" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    ecr_replica_region = "ap-southeast-1"
  }

  expect_failures = [aws_ecr_replication_configuration.this]
}

run "replica_region_equal_to_the_source_region" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    ecr_replica_region = "us-east-1"
  }

  expect_failures = [aws_ecr_replication_configuration.this]
}
