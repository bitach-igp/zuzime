# T-1543: a first apply must be able to PLAN every root. Terraform refuses a `count` or `for_each` whose value (or keys) depends on a
# resource attribute that does not exist until apply ("Invalid count argument ... cannot be determined until apply"). The first real
# plan of envs/staging failed on exactly that: modules/ecs-service decided its Postgres egress rule from `database_security_group_id ==
# null`, and the callers pass module.rds.security_group_id. The other whole-root tests (markets, edge-region) OVERRIDE module.rds with
# a known security group id, which is why they never saw it. This file overrides NO module and NO resource, so each root plans with
# the ids a first apply does not have yet: a mocked plan leaves every computed attribute (security group ids, ARNs, endpoints) unknown,
# exactly as a real plan of an empty account does. Each root first applies its certificate alone (as markets.tftest.hcl does), because
# the ACM validation records are the one thing a mock cannot know and a real plan can (the AWS provider knows domain_name at plan time).
# Providers are mocked, so nothing reaches AWS.

# ARNs are validated at plan time, so the partition, region and account the mocks return must be real-looking.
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

# The SES alias provider (T-1153): ses_enabled is false here, so nothing uses it, but the root declares it and an unmocked alias would
# look for real credentials.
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

variables {
  account_id              = "111111111111"
  shared_account_id       = "222222222222"
  hosted_zone_id          = "Z0000000000000000000"
  ecr_registry            = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
  preview_ecr_registry    = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
  image_tag               = "abc1234"
  locked_backup_vault_arn = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
  webhook_provider_cidrs  = ["198.51.100.0/24"]
  pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
  # T-0088: the images run by digest, from the release record; the tag only names the release.
  image_digests = {
    api     = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    worker  = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    admin   = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
    console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
    migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
  }
}


run "staging_certificate" {
  command = apply

  module {
    source = "./envs/staging"
  }

  plan_options {
    target = [aws_acm_certificate.this]
  }
}

run "staging_plans_with_every_id_unknown" {
  command = plan

  module {
    source = "./envs/staging"
  }

  # T-1544: EC2 allows one security group per name in a VPC. module.admin_alb (modules/alb) and module.admin (modules/ecs-service) were
  # both named "<env>-admin", and the first real apply failed InvalidGroup.Duplicate on the second. Every module that makes a group
  # lists its names (security_group_names); no two may be equal. A name is known at plan time, so this needs no apply.
  assert {
    condition     = length(concat(module.network.security_group_names, module.rds.security_group_names, module.migrate.security_group_names, module.alb.security_group_names, module.admin_alb.security_group_names, module.internal_alb.security_group_names, module.admin.security_group_names, module.console.security_group_names, flatten([for m in module.api : m.security_group_names]), flatten([for m in module.jit : m.security_group_names]), flatten([for m in module.worker : m.security_group_names]), [aws_security_group.db_tool.name])) == length(distinct(concat(module.network.security_group_names, module.rds.security_group_names, module.migrate.security_group_names, module.alb.security_group_names, module.admin_alb.security_group_names, module.internal_alb.security_group_names, module.admin.security_group_names, module.console.security_group_names, flatten([for m in module.api : m.security_group_names]), flatten([for m in module.jit : m.security_group_names]), flatten([for m in module.worker : m.security_group_names]), [aws_security_group.db_tool.name])))
    error_message = "T-1544: two security groups in staging share a name; EC2 refuses the second (InvalidGroup.Duplicate)"
  }
}

run "prod_certificate" {
  command = apply

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [aws_acm_certificate.this]
  }
}

run "prod_plans_with_every_id_unknown" {
  command = plan

  module {
    source = "./envs/prod"
  }

  # T-1544: EC2 allows one security group per name in a VPC. module.admin_alb (modules/alb) and module.admin (modules/ecs-service) were
  # both named "<env>-admin", and the first real apply failed InvalidGroup.Duplicate on the second. Every module that makes a group
  # lists its names (security_group_names); no two may be equal. A name is known at plan time, so this needs no apply.
  assert {
    condition     = length(concat(module.network.security_group_names, module.rds.security_group_names, module.migrate.security_group_names, module.alb.security_group_names, module.admin_alb.security_group_names, module.internal_alb.security_group_names, module.admin.security_group_names, module.console.security_group_names, flatten([for m in module.api : m.security_group_names]), flatten([for m in module.jit : m.security_group_names]), flatten([for m in module.worker : m.security_group_names]))) == length(distinct(concat(module.network.security_group_names, module.rds.security_group_names, module.migrate.security_group_names, module.alb.security_group_names, module.admin_alb.security_group_names, module.internal_alb.security_group_names, module.admin.security_group_names, module.console.security_group_names, flatten([for m in module.api : m.security_group_names]), flatten([for m in module.jit : m.security_group_names]), flatten([for m in module.worker : m.security_group_names]))))
    error_message = "T-1544: two security groups in prod share a name; EC2 refuses the second (InvalidGroup.Duplicate)"
  }
}
