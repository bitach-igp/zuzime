# T-1307: CloudFront's ACM certificate and CLOUDFRONT-scope WAF web ACL are made through the `aws.edge` provider in us-east-1, the
# only region AWS takes them in; everything else (the origin bucket, the regional certificate) stays on the workload provider. The
# stack region is eu-west-1 here, where T-1308 moves it. Providers are mocked, so nothing reaches AWS; each mock answers in its own
# region (ARNs, aws_region, the bucket's region), which is how an assertion tells which provider made a resource.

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

variables {
  region                  = "eu-west-1"
  account_id              = "111111111111"
  shared_account_id       = "222222222222"
  hosted_zone_id          = "Z0000000000000000000"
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
  # The web module's own inputs, for the module runs at the end (the env roots do not declare them).
  name                              = "zuz-staging-web"
  bucket_name                       = "zuz-staging-web-111111111111"
  domain_names                      = ["app.staging.zuz.example"]
  certificate_arn                   = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-00000000000e"
  kms_key_arn                       = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000000"
  s3_access_log_bucket              = "zuz-staging-logs-111111111111"
  cloudfront_log_bucket_domain_name = "zuz-staging-logs-111111111111.s3.amazonaws.com"
}

# A mocked plan cannot know the validation records, so the regional certificate (ACM gives the apex and its wildcard one shared
# CNAME) and then its records are applied alone against the mocks, the way a first real apply converges with -target.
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

# edge_region is not set, and its validation admits us-east-1 alone, so this run passing shows the default. (Terraform 1.9 crashes
# on an assert that reads a variable in a targeted run.)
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

  assert {
    condition     = split(":", aws_acm_certificate.edge.arn)[3] == "us-east-1" && split(":", aws_acm_certificate_validation.edge.certificate_arn)[3] == "us-east-1"
    error_message = "the edge certificate and its validation are made by the aws.edge provider, in us-east-1"
  }
  assert {
    condition     = split(":", aws_acm_certificate.this.arn)[3] == "eu-west-1" && split(":", aws_acm_certificate_validation.this.certificate_arn)[3] == "eu-west-1"
    error_message = "the regional certificate (ALBs, Client VPN) stays on the workload provider"
  }
  assert {
    condition     = aws_acm_certificate.edge.domain_name == aws_acm_certificate.this.domain_name && toset(aws_acm_certificate.edge.subject_alternative_names) == toset(aws_acm_certificate.this.subject_alternative_names) && aws_acm_certificate.edge.validation_method == "DNS"
    error_message = "the edge certificate names what the regional one names, validated by DNS"
  }
  # Step 0: ACM's DNS validation token works in any region, so the edge certificate reuses the regional record set; no second set.
  assert {
    condition     = length(aws_route53_record.acm_validation) > 0 && toset(aws_acm_certificate_validation.edge.validation_record_fqdns) == toset([for r in aws_route53_record.acm_validation : r.fqdn])
    error_message = "the edge certificate validates through the regional certificate's aws_route53_record.acm_validation records"
  }
}

run "staging_cloudfront_takes_the_edge_certificate" {
  command = plan
  module { source = "./envs/staging" }
  # Turns the Client VPN on, so its server certificate can be checked (IAM wants at least 1000 characters of metadata).
  variables { identity_center_saml_metadata = "<EntityDescriptor xmlns=\"urn:oasis:names:tc:SAML:2.0:metadata\" entityID=\"https://identitycenter.example\"/>${join("", [for i in range(1000) : " "])}" }

  assert {
    condition     = length(flatten([for m in [module.alb, module.admin_alb, module.internal_alb] : m.listener_certificate_arns])) == 4 && alltrue([for a in flatten([for m in [module.alb, module.admin_alb, module.internal_alb] : m.listener_certificate_arns]) : a == aws_acm_certificate_validation.this.certificate_arn])
    error_message = "every ALB listener (public with its webhook listener, admin, internal) serves the regional certificate"
  }
  assert {
    condition     = length(flatten([for m in [module.alb, module.admin_alb, module.internal_alb] : m.listener_ssl_policies])) == 4 && alltrue([for p in flatten([for m in [module.alb, module.admin_alb, module.internal_alb] : m.listener_ssl_policies]) : p == "ELBSecurityPolicy-TLS13-1-2-Res-2021-06"])
    error_message = "T-1541: every ALB listener (public with its webhook listener, admin, internal) is on the TLS 1.3 + 1.2 restricted policy (ECDHE with AES-GCM at 1.2) the api-tls-modern smoke check probes"
  }
  assert {
    condition     = module.network.client_vpn_server_certificate_arn == aws_acm_certificate_validation.this.certificate_arn
    error_message = "the Client VPN serves the regional certificate"
  }

  assert {
    condition     = module.web.viewer_certificate_arn == aws_acm_certificate_validation.edge.certificate_arn && module.web.viewer_certificate_arn != aws_acm_certificate_validation.this.certificate_arn
    error_message = "CloudFront uses the edge certificate's validated ARN, never the regional one"
  }
}

# Broken version: edge_region set to the workload region.
run "staging_refuses_an_edge_region_other_than_us_east_1" {
  command = plan
  module { source = "./envs/staging" }
  variables { edge_region = "eu-west-1" }
  expect_failures = [var.edge_region]
}

# Broken version: the edge certificate made by the workload provider in eu-west-1, as if `provider = aws.edge` were dropped.
run "staging_refuses_the_certificate_on_the_workload_provider" {
  command = plan
  module { source = "./envs/staging" }
  providers = { aws = aws, aws.dr = aws.dr, aws.ses = aws.ses, aws.dns = aws.dns, aws.edge = aws }
  plan_options { target = [aws_acm_certificate.edge] }
  expect_failures = [aws_acm_certificate.edge]
}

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

  assert {
    condition     = split(":", aws_acm_certificate_validation.edge.certificate_arn)[3] == "us-east-1" && split(":", aws_acm_certificate_validation.this.certificate_arn)[3] == "eu-west-1"
    error_message = "prod: the edge certificate is made by aws.edge in us-east-1, the regional one by the workload provider"
  }
  assert {
    condition     = aws_acm_certificate.edge.domain_name == aws_acm_certificate.this.domain_name && toset(aws_acm_certificate.edge.subject_alternative_names) == toset(aws_acm_certificate.this.subject_alternative_names) && aws_acm_certificate.edge.validation_method == "DNS"
    error_message = "prod: the edge certificate names what the regional one names, validated by DNS"
  }
  assert {
    condition     = length(aws_route53_record.acm_validation) > 0 && toset(aws_acm_certificate_validation.edge.validation_record_fqdns) == toset([for r in aws_route53_record.acm_validation : r.fqdn])
    error_message = "prod: the edge certificate validates through the regional record set"
  }
}

run "prod_cloudfront_takes_the_edge_certificate" {
  command = plan
  module { source = "./envs/prod" }
  # Turns the Client VPN on, so its server certificate can be checked (IAM wants at least 1000 characters of metadata).
  variables { identity_center_saml_metadata = "<EntityDescriptor xmlns=\"urn:oasis:names:tc:SAML:2.0:metadata\" entityID=\"https://identitycenter.example\"/>${join("", [for i in range(1000) : " "])}" }

  assert {
    condition     = length(flatten([for m in [module.alb, module.admin_alb, module.internal_alb] : m.listener_certificate_arns])) == 4 && alltrue([for a in flatten([for m in [module.alb, module.admin_alb, module.internal_alb] : m.listener_certificate_arns]) : a == aws_acm_certificate_validation.this.certificate_arn])
    error_message = "prod: every ALB listener (public with its webhook listener, admin, internal) serves the regional certificate"
  }
  assert {
    condition     = length(flatten([for m in [module.alb, module.admin_alb, module.internal_alb] : m.listener_ssl_policies])) == 4 && alltrue([for p in flatten([for m in [module.alb, module.admin_alb, module.internal_alb] : m.listener_ssl_policies]) : p == "ELBSecurityPolicy-TLS13-1-2-Res-2021-06"])
    error_message = "prod: T-1541: every ALB listener (public with its webhook listener, admin, internal) is on the TLS 1.3 + 1.2 restricted policy (ECDHE with AES-GCM at 1.2) the api-tls-modern smoke check probes"
  }
  assert {
    condition     = module.network.client_vpn_server_certificate_arn == aws_acm_certificate_validation.this.certificate_arn
    error_message = "prod: the Client VPN serves the regional certificate"
  }

  assert {
    condition     = module.web.viewer_certificate_arn == aws_acm_certificate_validation.edge.certificate_arn && module.web.viewer_certificate_arn != aws_acm_certificate_validation.this.certificate_arn
    error_message = "prod: CloudFront uses the edge certificate's validated ARN, never the regional one"
  }
}

run "prod_refuses_an_edge_region_other_than_us_east_1" {
  command = plan
  module { source = "./envs/prod" }
  variables { edge_region = "eu-west-1" }
  expect_failures = [var.edge_region]
}

run "prod_refuses_the_certificate_on_the_workload_provider" {
  command = plan
  module { source = "./envs/prod" }
  providers = { aws = aws, aws.dr = aws.dr, aws.ses = aws.ses, aws.dns = aws.dns, aws.edge = aws }
  plan_options { target = [aws_acm_certificate.edge] }
  expect_failures = [aws_acm_certificate.edge]
}

# The module alone, wired as both roots wire it: the web ACL (and the distribution using it) on aws.edge in us-east-1; the origin
# bucket on the workload provider, beside its SSE-KMS key and access-log bucket (S3 takes neither from another region).
run "web_module_puts_the_web_acl_on_the_edge_and_the_bucket_on_the_workload_provider" {
  command = apply
  module { source = "./modules/cloudfront-waf" }
  providers = { aws = aws, aws.edge = aws.edge }

  assert {
    condition     = split(":", aws_wafv2_web_acl.this.arn)[3] == "us-east-1" && aws_cloudfront_distribution.this.web_acl_id == aws_wafv2_web_acl.this.arn
    error_message = "the CLOUDFRONT-scope web ACL is made by the aws.edge provider, in us-east-1"
  }
  assert {
    condition     = aws_s3_bucket.site.region == "eu-west-1"
    error_message = "the origin bucket stays on the workload provider"
  }
}

# Broken versions of the module: aws.edge wired to the workload provider (eu-west-1); a certificate from eu-west-1. Separate runs: the
# web ACL's failure stops the plan before the distribution is reached.
run "web_module_refuses_an_edge_provider_outside_us_east_1" {
  command = plan
  module { source = "./modules/cloudfront-waf" }
  providers       = { aws = aws, aws.edge = aws }
  expect_failures = [aws_wafv2_web_acl.this]
}

run "web_module_refuses_a_certificate_outside_us_east_1" {
  command = plan
  module { source = "./modules/cloudfront-waf" }
  providers = { aws = aws, aws.edge = aws.edge }
  variables { certificate_arn = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-00000000000a" }
  expect_failures = [aws_cloudfront_distribution.this]
}
