# T-1383: envs/shared's interim Coming soon page (interim-site.tf) is off by default and plans nothing new; turned on it plans a private
# bucket, one CloudFront distribution (Origin Access Control, https only, TLS 1.2+, the two aliases), a us-east-1 certificate for the apex
# and www, its validation records, alias A and AAAA records for both names and the page object. Nothing reaches AWS.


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

run "default_off_creates_nothing_new" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = output.interim_site_enabled == false && output.interim_site_distribution_domain_name == null
    error_message = "interim_site_enabled defaults to false"
  }

  assert {
    condition     = length(aws_s3_bucket.interim) + length(aws_cloudfront_distribution.interim) + length(aws_acm_certificate.interim) + length(aws_s3_object.interim_index) + length(aws_route53_record.interim_site) + length(aws_route53_record.interim_validation) == 0
    error_message = "with the page off no bucket, distribution, certificate, object or record is planned"
  }
}

run "on_plans_the_page" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    interim_site_enabled = true
  }

  assert {
    condition     = aws_s3_bucket_public_access_block.interim[0].block_public_acls && aws_s3_bucket_public_access_block.interim[0].block_public_policy && aws_s3_bucket_public_access_block.interim[0].ignore_public_acls && aws_s3_bucket_public_access_block.interim[0].restrict_public_buckets
    error_message = "the bucket is private: every public access block is on"
  }

  assert {
    condition     = aws_s3_bucket.interim[0].bucket == "zuz-interim-site-111111111111" && aws_s3_bucket_logging.interim[0].target_bucket == "zuz-shared-logs-111111111111"
    error_message = "the bucket is named from the account variable and logs to the shared log bucket"
  }

  assert {
    condition     = aws_s3_object.interim_index[0].key == "index.html" && aws_s3_object.interim_index[0].content_type == "text/html; charset=utf-8" && aws_s3_object.interim_index[0].cache_control == "public, max-age=300"
    error_message = "index.html is text/html with a short cache"
  }

  assert {
    condition     = toset(aws_cloudfront_distribution.interim[0].aliases) == toset(["zuz.test", "www.zuz.test"]) && aws_cloudfront_distribution.interim[0].default_root_object == "index.html"
    error_message = "the distribution answers on the apex and www and serves index.html at /"
  }

  assert {
    condition     = one(aws_cloudfront_distribution.interim[0].default_cache_behavior).viewer_protocol_policy == "redirect-to-https" && one(aws_cloudfront_distribution.interim[0].viewer_certificate).minimum_protocol_version == "TLSv1.2_2021" && one(aws_cloudfront_distribution.interim[0].viewer_certificate).ssl_support_method == "sni-only"
    error_message = "http redirects to https and the minimum TLS version is 1.2"
  }

  assert {
    condition     = one(aws_cloudfront_distribution.interim[0].logging_config).prefix == "cloudfront/zuz-interim-site/" && aws_cloudfront_response_headers_policy.interim[0].name == "zuz-interim-site-security-headers"
    error_message = "CloudFront logs under its own prefix and the security headers policy exists"
  }

  assert {
    condition     = aws_s3_bucket.interim[0].force_destroy
    error_message = "the bucket can be destroyed with its versions when the page is turned off"
  }

  assert {
    condition     = aws_cloudfront_origin_access_control.interim[0].origin_access_control_origin_type == "s3" && aws_cloudfront_origin_access_control.interim[0].signing_behavior == "always" && aws_cloudfront_origin_access_control.interim[0].signing_protocol == "sigv4"
    error_message = "the origin is reached through Origin Access Control, always signed"
  }

  assert {
    condition     = aws_acm_certificate.interim[0].domain_name == "zuz.test" && aws_acm_certificate.interim[0].subject_alternative_names == toset(["www.zuz.test"]) && aws_acm_certificate.interim[0].validation_method == "DNS"
    error_message = "the certificate covers the apex and www, validated by DNS"
  }

  assert {
    condition     = toset(keys(aws_route53_record.interim_site)) == toset(["apex-A", "apex-AAAA", "www-A", "www-AAAA"]) && aws_route53_record.interim_site["apex-A"].name == "zuz.test" && aws_route53_record.interim_site["www-AAAA"].name == "www.zuz.test" && aws_route53_record.interim_site["www-AAAA"].type == "AAAA"
    error_message = "A and AAAA aliases for the apex and for www"
  }
}

# The certificate and the validation records need the certificate's validation options, which a plan leaves unknown: give them as a
# real one's would be (ACM issues one CNAME per name).
override_resource {
  target = aws_acm_certificate.interim
  values = {
    arn                       = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-0000000000a1"
    domain_validation_options = [for d in ["zuz.test", "www.zuz.test"] : { domain_name = d, resource_record_name = "_a1.${d}.", resource_record_type = "CNAME", resource_record_value = "_b2.${d}.acm-validations.aws." }]
  }
}

run "on_writes_a_validation_record_per_name" {
  command = apply

  module {
    source = "./envs/shared"
  }

  variables {
    interim_site_enabled = true
  }

  plan_options {
    target = [aws_route53_record.interim_validation]
  }

  assert {
    condition     = aws_route53_record.interim_validation["apex"].name == "_a1.zuz.test." && aws_route53_record.interim_validation["www"].name == "_a1.www.zuz.test." && alltrue([for r in values(aws_route53_record.interim_validation) : r.type == "CNAME" && r.allow_overwrite])
    error_message = "one DNS validation CNAME per certificate name, in the zone"
  }
}

run "on_outside_us_east_1_is_refused" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    interim_site_enabled = true
    region               = "eu-west-1"
    ecr_replica_region   = "us-east-1"
  }

  expect_failures = [aws_acm_certificate.interim]
}
