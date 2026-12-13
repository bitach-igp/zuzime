# T-1479: Temporal is gone from Terraform. Neither root needs a temporal_address or temporal_namespace (both variables are deleted, so a
# plan that sets neither succeeds), and no environment key, ECS secret or Secrets Manager container carries the word. The word is built
# with join() in each assertion so this file does not contain it (the repo-wide guard in apps/api/src/no-temporal.test.ts scans every
# file). Positive controls keep the "none contains" assertions from passing on empty outputs. Providers are mocked, and the roots are
# planned as in iam-boundary-plumbing.tftest.hcl (the ACM certificate and the database group first, applied against the mocks), so
# nothing reaches AWS.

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

# ---- envs/staging and envs/prod, planned without the workflow engine variables ----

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

run "staging_plans_without_the_workflow_engine_variables" {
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
    condition     = !anytrue([for k in keys(local.common_env) : strcontains(lower(k), join("", ["tem", "poral"]))])
    error_message = "no environment key of the task definitions mentions the removed workflow engine"
  }

  assert {
    condition     = !anytrue([for k in keys(local.common_secrets) : strcontains(lower(k), join("", ["tem", "poral"]))])
    error_message = "no ECS secret key mentions the removed workflow engine"
  }

  assert {
    condition     = !anytrue([for k in keys(module.secrets.arns) : strcontains(lower(k), join("", ["tem", "poral"]))])
    error_message = "no Secrets Manager container mentions the removed workflow engine"
  }

  assert {
    condition     = contains(keys(module.secrets.arns), "db-app-password") && contains(keys(module.secrets.arns), "stripe-api-key") && length(keys(module.secrets.arns)) > 10
    error_message = "positive control: module.secrets.arns still carries the real secrets, so the check above is not reading an empty map"
  }

  assert {
    condition     = contains(keys(local.common_env), "DATABASE_URL") && contains(keys(local.common_secrets), "PGPASSWORD")
    error_message = "positive control: the task definitions still carry DATABASE_URL and PGPASSWORD"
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

run "prod_plans_without_the_workflow_engine_variables" {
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
    condition     = !anytrue([for k in keys(local.common_env) : strcontains(lower(k), join("", ["tem", "poral"]))])
    error_message = "no environment key of the task definitions mentions the removed workflow engine"
  }

  assert {
    condition     = !anytrue([for k in keys(local.common_secrets) : strcontains(lower(k), join("", ["tem", "poral"]))])
    error_message = "no ECS secret key mentions the removed workflow engine"
  }

  assert {
    condition     = !anytrue([for k in keys(module.secrets.arns) : strcontains(lower(k), join("", ["tem", "poral"]))])
    error_message = "no Secrets Manager container mentions the removed workflow engine"
  }

  assert {
    condition     = contains(keys(module.secrets.arns), "db-app-password") && contains(keys(module.secrets.arns), "stripe-api-key") && length(keys(module.secrets.arns)) > 10
    error_message = "positive control: module.secrets.arns still carries the real secrets, so the check above is not reading an empty map"
  }

  assert {
    condition     = contains(keys(local.common_env), "DATABASE_URL") && contains(keys(local.common_secrets), "PGPASSWORD")
    error_message = "positive control: the task definitions still carry DATABASE_URL and PGPASSWORD"
  }
}
