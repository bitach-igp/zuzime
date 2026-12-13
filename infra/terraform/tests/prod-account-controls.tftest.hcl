# T-1316: the account-wide S3 public-access block of envs/prod waits behind manage_account_public_access_block (default false) until the
# owner has run docs/setup/prod-legacy.md's legacy audit: prod is shared with legacy systems, and the block would cut every public legacy
# bucket at once. These tests check, with mock providers (nothing reaches AWS):
#   - off by default: no aws_s3_account_public_access_block is planned;
#   - on: exactly one, with all four settings true;
#   - ZuZ's own buckets (the logs bucket and the web site bucket) keep their bucket-level blocks either way;
#   - staging's block stays unconditional.
# The "only account-level S3 resource" rule is checked by tools/release/prod-legacy-account-audit.test.mjs (a root-wide scan of the .tf files).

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
}

run "default_plans_no_account_block" {
  command = plan

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [aws_s3_account_public_access_block.this]
  }

  assert {
    condition     = var.manage_account_public_access_block == false
    error_message = "manage_account_public_access_block defaults to false"
  }

  assert {
    condition     = length(aws_s3_account_public_access_block.this) == 0
    error_message = "with the gate off (the default) no account-level S3 public-access block is planned"
  }
}

run "gate_on_plans_one_full_block" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    manage_account_public_access_block = true
  }

  plan_options {
    target = [aws_s3_account_public_access_block.this]
  }

  assert {
    condition     = length(aws_s3_account_public_access_block.this) == 1
    error_message = "with the gate on exactly one account-level S3 public-access block is planned"
  }

  assert {
    condition = (aws_s3_account_public_access_block.this[0].block_public_acls &&
      aws_s3_account_public_access_block.this[0].block_public_policy &&
      aws_s3_account_public_access_block.this[0].ignore_public_acls &&
    aws_s3_account_public_access_block.this[0].restrict_public_buckets)
    error_message = "the account block sets all four settings to true"
  }
}

# A child module's resources cannot be read from a root-level assert, so the bucket-level blocks are asserted on the two modules that
# create ZuZ's buckets (modules/log-bucket, modules/cloudfront-waf), planned as roots; the runs after them plan envs/prod with the gate off
# and on and check that the web bucket is still planned from its module, whatever the gate says (the logs bucket's wiring is checked by
# tools/release/prod-legacy-account-audit.test.mjs, which reads envs/prod/main.tf).
run "logs_bucket_module_blocks_public_access" {
  command = plan

  module {
    source = "./modules/log-bucket"
  }

  variables {
    name = "zuz-prod-logs-111111111111"
  }

  assert {
    condition = (aws_s3_bucket_public_access_block.this.block_public_acls &&
      aws_s3_bucket_public_access_block.this.block_public_policy &&
      aws_s3_bucket_public_access_block.this.ignore_public_acls &&
    aws_s3_bucket_public_access_block.this.restrict_public_buckets)
    error_message = "the logs bucket has a full bucket-level public-access block of its own"
  }
}

run "web_bucket_module_blocks_public_access" {
  command = plan

  module {
    source = "./modules/cloudfront-waf"
  }

  providers = {
    aws      = aws
    aws.edge = aws.edge
  }

  variables {
    name                              = "zuz-prod-web"
    bucket_name                       = "zuz-prod-web-111111111111"
    domain_names                      = ["app.zuz.example"]
    certificate_arn                   = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
    kms_key_arn                       = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000001"
    s3_access_log_bucket              = "zuz-prod-logs-111111111111"
    cloudfront_log_bucket_domain_name = "zuz-prod-logs-111111111111.s3.amazonaws.com"
  }

  plan_options {
    target = [aws_s3_bucket_public_access_block.site]
  }

  assert {
    condition = (aws_s3_bucket_public_access_block.site.block_public_acls &&
      aws_s3_bucket_public_access_block.site.block_public_policy &&
      aws_s3_bucket_public_access_block.site.ignore_public_acls &&
    aws_s3_bucket_public_access_block.site.restrict_public_buckets)
    error_message = "the web bucket has a full bucket-level public-access block of its own"
  }
}

run "own_buckets_planned_with_gate_off" {
  command = plan

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [module.web.aws_s3_bucket.site]
  }

  assert {
    condition     = module.web.bucket_name == "zuz-prod-web-111111111111"
    error_message = "the web bucket is planned from modules/cloudfront-waf with the account gate off"
  }
}

run "own_buckets_planned_with_gate_on" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    manage_account_public_access_block = true
  }

  plan_options {
    target = [module.web.aws_s3_bucket.site]
  }

  assert {
    condition     = module.web.bucket_name == "zuz-prod-web-111111111111"
    error_message = "the web bucket is planned from modules/cloudfront-waf with the account gate on"
  }
}

run "staging_block_stays_unconditional" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    account_id              = "444444444444"
    region                  = "il-central-1"
    markets                 = ["il", "us"]
    image_tag               = "abc1234"
    ecr_registry            = "111111111111.dkr.ecr.il-central-1.amazonaws.com"
    preview_ecr_registry    = "111111111111.dkr.ecr.us-east-1.amazonaws.com"
    locked_backup_vault_arn = "arn:aws:backup:eu-central-1:111111111111:backup-vault:zuz-locked"
  }

  plan_options {
    target = [aws_s3_account_public_access_block.this]
  }

  assert {
    condition = (aws_s3_account_public_access_block.this.block_public_acls &&
      aws_s3_account_public_access_block.this.block_public_policy &&
      aws_s3_account_public_access_block.this.ignore_public_acls &&
    aws_s3_account_public_access_block.this.restrict_public_buckets)
    error_message = "staging's account block is planned, all four settings true, with no gate (a new account holds no legacy buckets)"
  }
}
