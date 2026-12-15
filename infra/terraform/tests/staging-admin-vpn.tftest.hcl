# T-1561: staging's admin console runs only while its Client VPN exists. Without `identity_center_saml_metadata` there is no VPN,
# `module.network.client_vpn_source_cidrs` (the console's ADMIN_VPN_CIDRS) is empty and the console's config refuses to boot, so a
# service that wants one task never reaches steady state and `aws ecs wait services-stable` (the stability wait, step 10 in docs/setup/deploy.md) fails every release. The
# service therefore wants no task, and may scale to none, while the list is empty; it asks for one (scaling 1 to 2) the moment the list
# has an entry. Providers are mocked, so nothing reaches AWS. The same mocks and inputs as markets.tftest.hcl.
#
# The module's `ignore_changes = [desired_count]` (autoscaling owns the count after the first apply) means desired_count alone changes
# nothing on a service that exists; the bounds of its scalable target are what move it. So all three are asserted, and
# ecs-service-scaling.tftest.hcl asserts that the module keeps the first two apart.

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

# A real plan knows the database's security group from state; a mocked one has to be told.
override_module {
  target = module.rds
  outputs = {
    address                = "zuz.cluster-0000.il-central-1.rds.amazonaws.com"
    port                   = 5432
    database_name          = "club"
    security_group_id      = "sg-0000000000000000d"
    instance_arn           = "arn:aws:rds:il-central-1:111111111111:db:zuz"
    instance_identifier    = "zuz"
    master_user_secret_arn = "arn:aws:secretsmanager:il-central-1:111111111111:secret:rds-master-AbCdEf"
    replica_address        = null
  }
}

# The alarms module is exercised on its own (alarms.tftest.hcl); here only its inputs are checked.
override_module {
  target = module.alarms
  outputs = {
    pages_topic_arn    = "arn:aws:sns:il-central-1:111111111111:zuz-pages"
    tickets_topic_arn  = "arn:aws:sns:il-central-1:111111111111:zuz-tickets"
    kms_key_arn        = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    dashboard_names    = ["zuz-money-path", "zuz-infrastructure"]
    alarm_descriptions = []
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

# A mocked plan cannot know the ACM validation records, so the certificate is applied alone first, as markets.tftest.hcl does.
run "staging_certificate" {
  command = apply

  module {
    source = "./envs/staging"
  }

  plan_options {
    target = [aws_acm_certificate.this]
  }
}

run "staging_without_a_vpn_runs_no_admin_task" {
  command = plan

  module {
    source = "./envs/staging"
  }

  assert {
    condition     = length(module.network.client_vpn_source_cidrs) == 0
    error_message = "T-1561: this run is the case without a Client VPN (no identity_center_saml_metadata)"
  }

  assert {
    condition     = module.admin.scaling.desired_count == 0 && module.admin.scaling.min_capacity == 0 && module.admin.scaling.max_capacity == 0
    error_message = "T-1561: with no VPN subnets the admin service wants no task and its scalable target is held at 0 to 0, so the stability wait passes on an idle service"
  }

  # The other services are untouched.
  assert {
    condition     = module.console.scaling.min_capacity >= 1 && module.api["il"].scaling.min_capacity >= 1 && module.worker["il"].scaling.min_capacity >= 1
    error_message = "T-1561: only the admin service is gated on the VPN"
  }

  # Everything else about the admin service is unchanged: the same host, ALB rule and environment (the gate list stays empty, as before).
  assert {
    condition     = module.admin.environment["ADMIN_VPN_CIDRS"] == "" && module.admin.environment["ADMIN_ENVIRONMENT"] == "staging"
    error_message = "T-1561: the console still receives the VPN list (empty) and its other settings"
  }
}

run "staging_with_a_vpn_runs_the_admin_task" {
  command = plan

  module {
    source = "./envs/staging"
  }

  # IAM wants at least 1000 characters of metadata.
  variables {
    identity_center_saml_metadata = "<EntityDescriptor xmlns=\"urn:oasis:names:tc:SAML:2.0:metadata\" entityID=\"https://identitycenter.example\"/>${join("", [for i in range(1000) : " "])}"
  }

  assert {
    condition     = length(module.network.client_vpn_source_cidrs) > 0
    error_message = "T-1561: this run is the case with a Client VPN"
  }

  assert {
    condition     = module.admin.scaling.desired_count == 1 && module.admin.scaling.min_capacity == 1 && module.admin.scaling.max_capacity == 2
    error_message = "T-1561: with VPN subnets the admin service starts by itself: one task, scaling 1 to 2, as before"
  }

  assert {
    condition     = module.admin.environment["ADMIN_VPN_CIDRS"] == join(",", module.network.client_vpn_source_cidrs) && module.admin.environment["ADMIN_VPN_CIDRS"] != ""
    error_message = "T-1561: the console's VPN list is the network module's source CIDRs"
  }
}
