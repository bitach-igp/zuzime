# T-1305: envs/shared creates staging and adopts the existing prod account by id instead of creating one. prod_account_id (a variable,
# never a literal in envs/shared) feeds every ARN, pull account and principal that named the created prod account; the account itself
# is managed only once prod_account_joined is set, adopted by a one-time `terraform import` (no import block: Terraform 1.9.8 allows
# them only in the root module, and these runs load envs/shared as a module), and kept (prevent_destroy, ignore_changes). Staging, the
# organization and prod get distinct fixed ids, so a mix-up shows. Nothing reaches AWS.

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
  # arn: envs/shared's module.ecr reads the caller's issuing role through aws_iam_session_context, which validates it (T-0086).
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111", arn = "arn:aws:sts::111111111111:assumed-role/admin/test" }
  }
  # ARNs are validated at plan time, so they must look real.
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

# T-1319: envs/shared's aws.ecr_replica provider (the release repositories' replica region), mocked so it never looks for real credentials.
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

# T-1317: envs/shared's aws.vault provider (zuz-locked's region), mocked so it never looks for real credentials.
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

# The organization and staging are applied alone first (against the mocks), so their ids are known to the plans below, as a real
# organization's are after its first apply.
run "shared_organization" {
  command = apply

  module {
    source = "./envs/shared"
  }

  plan_options {
    target = [aws_organizations_organization.this, aws_organizations_account.member]
  }
}

# The owner's first apply: prod has not joined. Staging is created; no prod account resource is planned.
run "first_apply_creates_staging_and_no_prod_account" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = toset(keys(aws_organizations_account.member)) == toset(["staging"]) && length(aws_organizations_account.prod) == 0
    error_message = "with prod_account_joined unset, envs/shared plans the staging account alone and no prod account resource"
  }

  assert {
    condition     = var.prod_account_joined == false
    error_message = "prod_account_joined defaults to false"
  }

  assert {
    condition     = output.member_account_ids == { staging = "444444444444", prod = "555555555555" }
    error_message = "member_account_ids keeps its prod key, read from prod_account_id"
  }

  assert {
    condition = local.deploy_role_arns == {
      staging = "arn:aws:iam::444444444444:role/zuz-deploy"
      prod    = "arn:aws:iam::555555555555:role/zuz-deploy"
    }
    error_message = "deploy_role_arns (module.oidc's prod_deploy_role_arn among them) read prod's id from prod_account_id"
  }

  assert {
    condition = (
      local.prod_pipeline_deploy_role_arn == "arn:aws:iam::555555555555:role/zuz-prod-pipeline-deploy" &&
      local.prod_pipeline_starter_role_arn == "arn:aws:iam::555555555555:role/zuz-prod-pipeline-start" &&
      local.prod_pipeline_verify_role_arn == "arn:aws:iam::555555555555:role/zuz-prod-pipeline-verify"
    )
    error_message = "the prod pipeline's deploy, starter and verify role ARNs are composed from prod_account_id"
  }

  assert {
    condition = local.release_pull_account_ids == ["444444444444", "555555555555"] && local.preview_pull_account_ids == ["444444444444"] && toset(local.release_pull_principal_patterns) == toset([
      "arn:aws:iam::444444444444:role/zuz-staging-*-execution",
      "arn:aws:iam::555555555555:role/zuz-prod-*-execution",
      "arn:aws:iam::555555555555:role/zuz-prod-pipeline-verify",
    ])
    error_message = "ECR: release images are pulled by staging and prod (prod_account_id), previews by staging alone"
  }

  assert {
    condition = toset(local.member_ids) == toset(["444444444444", "555555555555"]) && toset(flatten([
      for st in data.aws_iam_policy_document.vault.statement : [for p in st.principals : p.identifiers]
    ])) == toset(["arn:aws:iam::444444444444:root", "arn:aws:iam::555555555555:root"])
    error_message = "module.kms_backup's cross_account_ids and the zuz-locked vault's principals are staging and prod (prod_account_id)"
  }
}

# Broken versions of the inputs.
run "member_accounts_refuses_a_prod_key" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    member_accounts = {
      staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
      prod    = { name = "club-prod", email = "aws+club-prod@zuz.test" }
    }
  }

  expect_failures = [var.member_accounts]
}

run "prod_account_id_must_be_twelve_digits" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    prod_account_id = "55555555555"
  }

  expect_failures = [var.prod_account_id]
}

run "prod_account_id_must_not_be_club_shared" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    prod_account_id = "111111111111"
  }

  # Targeted: module.oidc also refuses prod pipeline roles in club-shared's own account (T-0078), a failure no test can expect from a
  # nested module; the guard alone must catch it here.
  plan_options {
    target = [terraform_data.prod_account_guard]
  }

  expect_failures = [terraform_data.prod_account_guard]
}

run "prod_account_id_must_not_be_staging" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    prod_account_id = "444444444444"
  }

  # Targeted, as above: module.oidc's variables also refuse staging's id as prod's.
  plan_options {
    target = [terraform_data.prod_account_guard]
  }

  expect_failures = [terraform_data.prod_account_guard]
}

# Once prod has joined: exactly one prod account resource is planned (in the owner's step 3 it is already in state from the one-time
# `terraform import`). Its id postcondition (self.id == var.prod_account_id) is NOT run here: in Terraform 1.9.8 an override's id is
# unknown at plan, so the postcondition is deferred, and applying the account in a test leaves a prevent_destroy resource that the
# test's teardown cannot destroy. The postcondition was checked by hand without prevent_destroy (T-1305's pull request).
run "joined_prod_account_is_planned_once_and_kept_open" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    prod_account_joined = true
    prod_account_email  = "legacy-root@zuz.test"
  }

  assert {
    condition     = length(aws_organizations_account.prod) == 1 && aws_organizations_account.prod[0].close_on_deletion == false
    error_message = "with prod_account_joined, exactly one prod account resource, never closed by Terraform"
  }

  assert {
    condition     = toset(keys(aws_organizations_account.member)) == toset(["staging"]) && output.member_account_ids == { staging = "444444444444", prod = "555555555555" }
    error_message = "joining creates nothing new: staging is still the only created account and prod's id is still the variable"
  }
}

run "joined_prod_account_needs_its_email" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    prod_account_joined = true
  }

  expect_failures = [var.prod_account_email]
}

run "joined_prod_account_refuses_a_placeholder_email" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    prod_account_joined = true
    prod_account_email  = "aws+club-prod@zuz.example"
  }

  expect_failures = [var.prod_account_email]
}
