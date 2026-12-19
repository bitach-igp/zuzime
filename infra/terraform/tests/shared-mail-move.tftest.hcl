# T-1381: envs/shared passes the mail-move variables (Google Workspace MX, apex verification, extra DKIM, SPF includes) through to
# modules/mail-records, and with none set plans exactly today's records (no MX, one apex TXT with the Postmark SPF). Nothing reaches AWS.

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

override_resource {
  target = aws_organizations_account.member["extra"]
  values = { id = "666666666666" }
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

run "defaults_plan_no_mx_and_only_the_postmark_spf" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = module.mail_records.apex_txt == ["v=spf1 include:spf.mtasv.net ~all"] && length(module.mail_records.mx) == 0 && length(module.mail_records.extra_dkim_names) == 0
    error_message = "with no mail-move values the zone plans today's records: the Postmark SPF alone, no MX, no extra DKIM"
  }
}

run "owner_values_reach_the_module" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    spf_includes           = ["_spf.google.com", "spf.mtasv.net"]
    mx_records             = [{ priority = 1, host = "smtp.google.com." }]
    apex_txt_verifications = ["google-site-verification=abc123"]
    extra_dkim             = { google = "v=DKIM1;k=rsa;p=AAAA" }
  }

  assert {
    condition     = module.mail_records.apex_txt == ["v=spf1 include:_spf.google.com include:spf.mtasv.net ~all", "google-site-verification=abc123"]
    error_message = "the SPF includes and the verification share the one apex TXT record set"
  }

  assert {
    condition     = module.mail_records.mx == ["1 smtp.google.com."] && module.mail_records.extra_dkim_names == ["google._domainkey.zuz.test"]
    error_message = "the MX and the extra DKIM selector reach the module"
  }
}
